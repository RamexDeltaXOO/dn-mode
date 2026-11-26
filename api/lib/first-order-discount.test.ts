import { describe, expect, it, vi } from "vitest";
import { parseFirstOrderDiscountPercent } from "@contracts/constants";
import { firstOrderDiscountCents, resolveFirstOrderDiscount } from "./first-order-discount";

type CheckoutDb = Parameters<typeof resolveFirstOrderDiscount>[0];

function checkoutDb(...results: unknown[][]) {
  const select = vi.fn(() => {
    const rows = results.shift();
    return {
      from: () => ({
        leftJoin: () => ({
          where: () => ({
            limit: async () => rows,
            orderBy: async () => rows,
          }),
        }),
      }),
    };
  });
  return { select } as unknown as CheckoutDb;
}

describe("remise de première commande", () => {
  it("accepte un taux entier de 0 à 100 et arrondit au centime", () => {
    expect(parseFirstOrderDiscountPercent("0")).toBe(0);
    expect(parseFirstOrderDiscountPercent(" 100 ")).toBe(100);
    expect(parseFirstOrderDiscountPercent("101")).toBeUndefined();
    expect(parseFirstOrderDiscountPercent("10.5")).toBeUndefined();
    expect(firstOrderDiscountCents(2590, 10)).toBe(259);
    expect(firstOrderDiscountCents(2590, 15)).toBe(389);
  });

  it("bloque une deuxième tentative pendant la réservation de la remise", async () => {
    const db = checkoutDb([], [{ orderId: 1, createdAt: new Date(), paymentId: null, intentId: null }]);
    await expect(resolveFirstOrderDiscount(db, "client@example.test", 10, null))
      .rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("revérifie l'historique si le paiement est confirmé pendant la recherche", async () => {
    const db = checkoutDb([], [], [{ id: 1 }]);
    await expect(resolveFirstOrderDiscount(db, "client@example.test", 10, null)).resolves.toBe(0);
  });
});
