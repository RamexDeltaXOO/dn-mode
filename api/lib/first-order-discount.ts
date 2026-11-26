import { createHash } from "node:crypto";
import { and, desc, eq, gt, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";
import { drizzle, type MySql2Database } from "drizzle-orm/mysql2";
import type { RowDataPacket } from "mysql2";
import type Stripe from "stripe";
import { TRPCError } from "@trpc/server";
import { ConfigKeys, DEFAULT_FIRST_ORDER_DISCOUNT_PERCENT, parseFirstOrderDiscountPercent } from "@contracts/constants";
import { orders, payments, siteConfig } from "@db/schema";
import { getDb } from "../queries/connection";
import { isValidOrderConfirmToken } from "./order-token";

const CHECKOUT_RESERVATION_MS = 30 * 60 * 1000;
type CheckoutDb = Pick<ReturnType<typeof drizzle>, "select" | "update">;
type PreviousAttempt = { orderId: number; confirmToken: string };

function checkoutInProgress() {
  return new TRPCError({
    code: "CONFLICT",
    message: "Un paiement est déjà en cours pour cette adresse. Reprenez ce paiement ou réessayez plus tard.",
  });
}

export function firstOrderDiscountCents(subtotalCents: number, percent: number) {
  return Math.round(subtotalCents * percent / 100);
}

export async function getFirstOrderDiscountPercent(db: CheckoutDb = getDb()) {
  const [setting] = await db.select({ value: siteConfig.value }).from(siteConfig)
    .where(eq(siteConfig.key, ConfigKeys.firstOrderDiscountPercent));
  return parseFirstOrderDiscountPercent(setting?.value ?? "") ?? DEFAULT_FIRST_ORDER_DISCOUNT_PERCENT;
}

/** Sérialise la création des paiements pour une même adresse sur tous les serveurs. */
export async function withCheckoutLock<T>(email: string, run: (db: MySql2Database) => Promise<T>) {
  const key = createHash("sha256").update(`checkout:${email}`).digest("hex");
  const connection = await getDb().$client.promise().getConnection();
  try {
    const [[row]] = await connection.query<RowDataPacket[]>("SELECT GET_LOCK(?, 3) AS acquired", [key]);
    if (row?.acquired !== 1) throw checkoutInProgress();
    return await run(drizzle({ client: connection }));
  } finally {
    try {
      await connection.query("DO RELEASE_LOCK(?)", [key]);
      connection.release();
    } catch {
      connection.destroy();
    }
  }
}

function ordersForEmail(email: string) {
  return sql`LOWER(TRIM(${orders.email})) = ${email}`;
}

async function hasCompletedOrder(db: CheckoutDb, email: string) {
  const [order] = await db.select({ id: orders.id }).from(orders)
    .leftJoin(payments, eq(payments.orderId, orders.id))
    .where(and(ordersForEmail(email), or(
      inArray(orders.status, ["processing", "shipped", "delivered"]),
      inArray(payments.status, ["succeeded", "refunded"]),
    ))).limit(1);
  return Boolean(order);
}

/** Libère la remise uniquement après annulation de l'ancien paiement. */
export async function resolveFirstOrderDiscount(
  db: CheckoutDb,
  email: string,
  percent: number,
  stripe: Stripe | null,
  previousAttempt?: PreviousAttempt,
) {
  if (percent === 0 || await hasCompletedOrder(db, email)) return 0;

  const reserved = await db.select({
    orderId: orders.id,
    createdAt: orders.createdAt,
    paymentId: payments.id,
    intentId: payments.stripePaymentIntentId,
  }).from(orders).leftJoin(payments, eq(payments.orderId, orders.id))
    .where(and(
      ordersForEmail(email),
      gt(orders.discount, "0"),
      or(
        eq(orders.status, "pending"),
        and(eq(orders.status, "cancelled"), isNotNull(payments.stripePaymentIntentId),
          or(isNull(payments.status), inArray(payments.status, ["pending", "failed"]))),
      ),
    )).orderBy(desc(orders.id));

  for (const attempt of reserved) {
    const canReplace = previousAttempt?.orderId === attempt.orderId &&
      isValidOrderConfirmToken(attempt.orderId, previousAttempt.confirmToken);
    if (!canReplace && Date.now() - attempt.createdAt.getTime() < CHECKOUT_RESERVATION_MS) {
      throw checkoutInProgress();
    }

    if (attempt.intentId) {
      if (!stripe) throw checkoutInProgress();
      const options = { timeout: 10_000, maxNetworkRetries: 0 };
      const intent = await stripe.paymentIntents.retrieve(attempt.intentId, {}, options);
      if (intent.status === "succeeded") return 0;
      if (intent.status === "processing" || intent.status === "requires_capture") throw checkoutInProgress();
      if (intent.status !== "canceled") await stripe.paymentIntents.cancel(intent.id, {}, options);
      if (attempt.paymentId !== null) {
        await db.update(payments).set({ status: "cancelled" }).where(eq(payments.id, attempt.paymentId));
      }
    }

    await db.update(orders).set({ status: "cancelled" })
      .where(and(eq(orders.id, attempt.orderId), eq(orders.status, "pending")));
  }

  // Une confirmation peut arriver entre les lectures, y compris si elle
  // fait disparaître la tentative de la liste des commandes en attente.
  return await hasCompletedOrder(db, email) ? 0 : percent;
}
