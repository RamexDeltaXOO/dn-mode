import { z } from "zod";
import { createRouter, publicQuery } from "./middleware";
import { getDb } from "./queries/connection";
import { payments, orders, orderItems, products, siteConfig } from "@db/schema";
import { and, eq } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { ConfigKeys, EmailTemplateKeys } from "@contracts/constants";
import { quoteShipping } from "./lib/shipping";
import { contentWeightGrams, getWeightSettings } from "./lib/weight";
import { buildOrderEmailVariables } from "./order-router";
import { sendTemplateEmail } from "./lib/mailer";
import { decrementStockForOrder } from "./lib/stock";
import { orderItemsInput, shortText } from "./lib/order-input";
import { isValidOrderConfirmToken, orderConfirmToken } from "./lib/order-token";
import { clientIp, hitRateLimit } from "./lib/rate-limit";
import { env } from "./lib/env";
import { firstOrderDiscountCents, getFirstOrderDiscountPercent, resolveFirstOrderDiscount, withCheckoutLock } from "./lib/first-order-discount";

const MIN_STRIPE_AMOUNT_CENTS = 50;

// Get Stripe key from DB config or env
async function getStripeKey(): Promise<string> {
  try {
    const db = getDb();
    const [config] = await db.select().from(siteConfig).where(eq(siteConfig.key, ConfigKeys.stripeSecretKey));
    if (config?.value) return config.value;
  } catch { /* ignore */ }
  return process.env.STRIPE_SECRET_KEY || "sk_test_dummy";
}

// Lazy load stripe
let stripeInstance: import("stripe").Stripe | null = null;
export async function getStripe() {
  if (!stripeInstance) {
    const key = await getStripeKey();
    if (key === "sk_test_dummy") return null;
    const { default: Stripe } = await import("stripe");
    stripeInstance = new Stripe(key);
  }
  return stripeInstance;
}

/**
 * Passe une commande payee de pending a processing, en une seule requete
 * conditionnelle : si la page de paiement et le webhook Stripe arrivent en
 * meme temps, un seul gagne. Lui seul retire le stock et envoie l'email de
 * confirmation. Renvoie la commande a jour.
 */
export async function markOrderPaid(orderId: number, req?: Request) {
  const db = getDb();
  const updateResult = await db
    .update(orders)
    .set({ status: "processing" })
    .where(and(eq(orders.id, orderId), eq(orders.status, "pending")));
  const justConfirmed =
    Number((updateResult as unknown as Array<{ affectedRows?: number }>)[0]?.affectedRows ?? 0) > 0;

  if (justConfirmed) {
    await decrementStockForOrder(orderId);
  }

  const [order] = await db.select().from(orders).where(eq(orders.id, orderId));

  if (order && justConfirmed) {
    try {
      const items = await db.select().from(orderItems).where(eq(orderItems.orderId, order.id));
      const variables = await buildOrderEmailVariables({ order, items, req });
      const result = await sendTemplateEmail({
        to: order.email,
        templateKey: EmailTemplateKeys.orderConfirmation,
        variables,
      });
      if (!result.success) {
        console.error("[email] confirmation non envoyee:", result.error);
      }
    } catch (error) {
      console.error("[email] confirmation a echoue:", error);
    }
  }

  return order;
}

/** Numero de commande unique (meme schema que order-router). */
function generateOrderNumber(): string {
  const now = new Date();
  const day = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  let suffix = "";
  for (let i = 0; i < 5; i++) {
    suffix += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return `DNM-${day}-${suffix}`;
}

export const stripeRouter = createRouter({
  getConfig: publicQuery.query(async () => {
    try {
      const db = getDb();
      const [pk] = await db.select().from(siteConfig).where(eq(siteConfig.key, ConfigKeys.stripePublishableKey));
      const secretKey = await getStripeKey();
      return {
        publishableKey: pk?.value || "pk_test_dummy",
        hasSecretKey: secretKey !== "" && secretKey !== "sk_test_dummy",
        firstOrderDiscountPercent: await getFirstOrderDiscountPercent(db),
      };
    } catch {
      return { publishableKey: "pk_test_dummy", hasSecretKey: false, firstOrderDiscountPercent: 0 };
    }
  }),

  createPaymentIntent: publicQuery
    .input(
      z.object({
        email: z.string().trim().email().max(255),
        previousAttempt: z.object({
          orderId: z.number().int().positive(),
          confirmToken: z.string().max(200),
        }).optional(),
        items: orderItemsInput,
        shipping: z.object({
          firstName: z.string().trim().min(1).max(100),
          lastName: z.string().trim().min(1).max(100),
          address: z.string().trim().min(5).max(500),
          city: z.string().trim().min(2).max(100),
          postalCode: z.string().trim().regex(/^[0-9]{5}$/, "Code postal francais invalide"),
          country: z.literal("France"),
          phone: z.string().trim().min(10).max(30),
        }),
        shippingMethodId: z.number().int().positive(),
        servicePoint: z.object({
          id: shortText(100),
          name: shortText(255),
          address: shortText(500),
        }).optional(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      // Chaque appel cree une commande : freine les robots.
      hitRateLimit(`payment-intent:${clientIp(ctx.req)}`, 20, 10 * 60 * 1000);
      const db = getDb();

      // Calculate totals
      let subtotalCents = 0;
      const orderItemsData: Array<{
        productId: number;
        productName: string;
        quantity: number;
        unitPrice: string;
        totalPrice: string;
        color: string | null;
        size: string | null;
        weightGrams: number | null;
      }> = [];

      for (const item of input.items) {
        const [product] = await db
          .select()
          .from(products)
          .where(eq(products.id, item.productId));
        // Produit supprime ou retire de la vente dans le CRM.
        if (!product || product.isActive === false) continue;
        const price = parseFloat(String(product.price));
        const itemTotalCents = Math.round(price * 100) * item.quantity;
        subtotalCents += itemTotalCents;
        orderItemsData.push({
          productId: item.productId,
          productName: product.name,
          quantity: item.quantity,
          unitPrice: String(product.price),
          totalPrice: (itemTotalCents / 100).toFixed(2),
          color: item.color || null,
          size: item.size || null,
          weightGrams: product.weightGrams ?? null,
        });
      }

      if (orderItemsData.length === 0) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Ces articles ne sont plus disponibles." });
      }

      // Poids reel du panier, emballage compris.
      const weightSettings = await getWeightSettings();
      const weightGrams =
        contentWeightGrams(orderItemsData, weightSettings.fallbackGrams) +
        weightSettings.packagingGrams;

      // Livraison offerte au-dela du seuil configure (100€ par defaut).
      const subtotal = subtotalCents / 100;
      const quote = await quoteShipping({
        subtotal,
        methodId: input.shippingMethodId ?? null,
        weightGrams,
      });
      // Revalidation serveur : ni adresse ni relais ni methode manquants,
      // meme si un client contourne les validations du navigateur.
      if (quote.methodId !== input.shippingMethodId || quote.weightOutOfRange) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Ce mode de livraison n'est plus disponible pour ce panier.",
        });
      }
      if (quote.requiresServicePoint && !input.servicePoint) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Choisissez un point relais avant de passer au paiement.",
        });
      }
      if (!quote.requiresServicePoint && input.servicePoint) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Cette livraison a domicile n'utilise pas de point relais.",
        });
      }
      const shippingCost = quote.cost;
      const email = input.email.toLowerCase();
      const stripe = await getStripe();
      return withCheckoutLock(email, async (checkoutDb) => {
        const configuredPercent = await getFirstOrderDiscountPercent(checkoutDb);
        const discountPercent = await resolveFirstOrderDiscount(checkoutDb, email, configuredPercent, stripe, input.previousAttempt);
        const discountCents = firstOrderDiscountCents(subtotalCents, discountPercent);
        const discount = discountCents / 100;
        const totalCents = subtotalCents + Math.round(shippingCost * 100) - discountCents;
        const total = totalCents / 100;
        if (totalCents > 0 && totalCents < MIN_STRIPE_AMOUNT_CENTS) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Le total à payer doit être d’au moins 0,50 €. Modifiez votre panier ou le mode de livraison.",
          });
        }
        if (totalCents > 0 && !stripe && env.isProduction) {
          throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: "Le paiement en ligne est temporairement indisponible." });
        }

        const orderNumber = generateOrderNumber();
        const orderId = await checkoutDb.transaction(async (tx) => {
          const [result] = await tx.insert(orders).values({
            orderNumber,
            email,
            ...input.shipping,
            subtotal: subtotal.toFixed(2),
            shippingCost: shippingCost.toFixed(2),
            discount: discount.toFixed(2),
            total: total.toFixed(2),
            shippingMethodId: quote.methodId,
            shippingCarrier: quote.carrier,
            shippingMethodName: quote.methodName,
            servicePointId: input.servicePoint?.id || null,
            servicePointName: input.servicePoint?.name || null,
            servicePointAddress: input.servicePoint?.address || null,
          });
          const id = Number(result.insertId);
          await tx.insert(orderItems).values(orderItemsData.map((item) => ({ ...item, orderId: id })));
          return id;
        });
        const receipt = {
          orderId, orderNumber, subtotal, shippingCost, discount, discountPercent, total,
          confirmToken: orderConfirmToken(orderId),
        };

        if (totalCents === 0) return { ...receipt, clientSecret: null };
        if (!stripe) return { ...receipt, clientSecret: "pi_demo_secret" };

        try {
          const paymentIntent = await stripe.paymentIntents.create({
            amount: totalCents,
            currency: "eur",
            automatic_payment_methods: { enabled: true },
            metadata: {
              orderId: String(orderId),
              orderNumber,
              email,
            },
          }, { timeout: 10_000, maxNetworkRetries: 0 });

          if (!paymentIntent.client_secret) throw new Error("PaymentIntent without a client secret");

          await checkoutDb.insert(payments).values({
            orderId,
            stripePaymentIntentId: paymentIntent.id,
            amount: total.toFixed(2),
            currency: "eur",
            status: "pending",
          });

          return { ...receipt, clientSecret: paymentIntent.client_secret };
        } catch (error) {
          // Le secret du PaymentIntent n'a jamais été remis au navigateur.
          await checkoutDb.update(orders).set({ status: "cancelled" }).where(eq(orders.id, orderId));
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            cause: error,
          });
        }
      });
    }),

  confirmPayment: publicQuery
    .input(z.object({
      // Absent au retour d'un moyen de paiement qui redirige (PayPal,
      // Klarna...) : la commande est alors retrouvee via le paiement.
      orderId: z.number().int().optional(),
      paymentIntentId: z.string().max(255).optional(),
      // Remis par createPaymentIntent : prouve que ce navigateur a cree la
      // commande quand aucun paiement Stripe ne peut le faire (mode demo).
      confirmToken: z.string().max(200).optional(),
    }).refine((v) => v.orderId !== undefined || !!v.paymentIntentId, {
      message: "orderId ou paymentIntentId requis",
    }))
    .mutation(async ({ ctx, input }) => {
      const db = getDb();

      let orderId = input.orderId;
      if (orderId === undefined) {
        const [byIntent] = await db
          .select()
          .from(payments)
          .where(eq(payments.stripePaymentIntentId, input.paymentIntentId!));
        orderId = byIntent?.orderId ?? undefined;
      }
      if (orderId === undefined) throw new TRPCError({ code: "NOT_FOUND", message: "Commande introuvable" });

      const [existing] = await db.select().from(orders).where(eq(orders.id, orderId));
      if (!existing) throw new TRPCError({ code: "NOT_FOUND", message: "Commande introuvable" });

      // Cette route est publique : quand Stripe est configure, on verifie
      // aupres de Stripe que le paiement de CETTE commande a bien abouti avant
      // de la valider et de retirer le stock.
      const stripe = await getStripe();
      if (Number(existing.total) === 0) {
        if (!isValidOrderConfirmToken(orderId, input.confirmToken)) {
          throw new TRPCError({ code: "FORBIDDEN", message: "Commande introuvable" });
        }
      } else if (stripe) {
        const [payment] = await db.select().from(payments).where(eq(payments.orderId, orderId));
        if (!payment?.stripePaymentIntentId || payment.stripePaymentIntentId !== input.paymentIntentId) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Paiement introuvable pour cette commande" });
        }
        const intent = await stripe.paymentIntents.retrieve(payment.stripePaymentIntentId);
        if (intent?.status !== "succeeded") {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Le paiement n'a pas abouti" });
        }
        await db
          .update(payments)
          .set({ status: "succeeded" })
          .where(eq(payments.stripePaymentIntentId, payment.stripePaymentIntentId));
      } else if (env.isProduction || !isValidOrderConfirmToken(orderId, input.confirmToken)) {
        // Mode demo : sans ce jeton, n'importe qui pouvait valider (et lire)
        // la commande d'un autre en essayant les numeros un par un.
        throw new TRPCError({ code: "FORBIDDEN", message: "Commande introuvable" });
      }

      const order = await markOrderPaid(orderId, ctx.req);
      if (order?.status === "cancelled") {
        throw new TRPCError({ code: "CONFLICT", message: "Cette commande a expiré ou a été annulée." });
      }
      // Uniquement ce qu'affiche la page de confirmation : ni adresse, ni
      // email, ni telephone.
      return {
        order: order
          ? {
              orderNumber: order.orderNumber,
              shippingCarrier: order.shippingCarrier,
              shippingMethodName: order.shippingMethodName,
              servicePointName: order.servicePointName,
              servicePointAddress: order.servicePointAddress,
            }
          : null,
      };
    }),
});
