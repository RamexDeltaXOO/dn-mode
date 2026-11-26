import { z } from "zod";
import { eq, sql } from "drizzle-orm";
import { createRouter, publicQuery, adminQuery } from "./middleware";
import { getDb } from "./queries/connection";
import { siteConfig } from "@db/schema";
import { ConfigKeys, HomeImageDefaults, HomeTextDefaults, parseFirstOrderDiscountPercent, type HomeTexts } from "@contracts/constants";
import { SeoDefaults } from "@contracts/seo";
import { TRPCError } from "@trpc/server";
import { getConfigValues } from "./lib/site-config";
import { LEGAL_DOCUMENTS, LEGAL_DOCUMENT_TYPES } from "@contracts/legal";

export const configRouter = createRouter({
  // Reserve a l'admin : la configuration contient les cles secretes
  // (Stripe, Sendcloud, stockage...).
  list: adminQuery.query(async () => {
    const db = getDb();
    return db.select().from(siteConfig);
  }),

  /**
   * Visuels de la page d'accueil. Expose uniquement ces deux cles, jamais
   * le reste de la configuration, et retombe sur les images par defaut.
   */
  homeImages: publicQuery.query(async () => {
    const values = await getConfigValues([ConfigKeys.homeHeroImage, ConfigKeys.homeLookImage]);
    return {
      hero: values[ConfigKeys.homeHeroImage]?.trim() || HomeImageDefaults.hero,
      look: values[ConfigKeys.homeLookImage]?.trim() || HomeImageDefaults.look,
    };
  }),

  /**
   * Textes du site modifiables depuis le CRM (accueil, bandeau), nom et
   * description du site, lien Instagram. Liste blanche : rien d'autre de la
   * configuration ne sort.
   */
  siteContent: publicQuery.query(async () => {
    const textKeys: Record<keyof HomeTexts, string> = {
      heroButton: ConfigKeys.homeHeroButton,
      heroCollection: ConfigKeys.homeHeroCollection,
      brandText: ConfigKeys.homeBrandText,
      productsLink: ConfigKeys.homeProductsLink,
      productsCollection: ConfigKeys.homeProductsCollection,
      lookButton: ConfigKeys.homeLookButton,
      lookCollection: ConfigKeys.homeLookCollection,
      reviewsTitle: ConfigKeys.homeReviewsTitle,
      bannerMessages: ConfigKeys.bannerMessages,
    };
    const values = await getConfigValues([
      ...Object.values(textKeys),
      ConfigKeys.instagramUrl,
      ConfigKeys.siteName,
      ConfigKeys.siteDescription,
    ]);
    const texts = Object.fromEntries(
      (Object.keys(textKeys) as Array<keyof HomeTexts>).map((k) => [
        k,
        values[textKeys[k]]?.trim() || HomeTextDefaults[k],
      ]),
    ) as HomeTexts;
    return {
      texts,
      instagramUrl: values[ConfigKeys.instagramUrl]?.trim() || "https://www.instagram.com",
      siteName: values[ConfigKeys.siteName]?.trim() || SeoDefaults.siteName,
      siteDescription: values[ConfigKeys.siteDescription]?.trim() || SeoDefaults.description,
    };
  }),

  /** Uniquement le document demandé, jamais la configuration privée du CRM. */
  legalDocument: publicQuery
    .input(z.object({ type: z.enum(LEGAL_DOCUMENT_TYPES) }))
    .query(async ({ input }) => {
      const document = LEGAL_DOCUMENTS[input.type];
      const values = await getConfigValues([document.configKey]);
      return {
        title: document.title,
        content: values[document.configKey]?.trim() || document.defaultContent,
      };
    }),

  getByKey: adminQuery
    .input(z.object({ key: z.string() }))
    .query(async ({ input }) => {
      const db = getDb();
      const [config] = await db.select().from(siteConfig).where(eq(siteConfig.key, input.key));
      return config || null;
    }),

  set: adminQuery
    .input(z.object({
      key: z.string().min(1),
      value: z.string(),
    }))
    .mutation(async ({ input }) => {
      if (input.key === ConfigKeys.firstOrderDiscountPercent && parseFirstOrderDiscountPercent(input.value) === undefined) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "Saisissez un pourcentage entier entre 0 et 100." });
      }
      const db = getDb();
      await db.insert(siteConfig).values(input).onDuplicateKeyUpdate({ set: { value: input.value } });
      return { success: true };
    }),

  delete: adminQuery
    .input(z.object({ key: z.string() }))
    .mutation(async ({ input }) => {
      const db = getDb();
      await db.delete(siteConfig).where(eq(siteConfig.key, input.key));
      return { success: true };
    }),

  getStats: adminQuery.query(async () => {
    const db = getDb();
    const result = await db.execute(sql`SELECT COUNT(*) as count FROM site_config`);
    return { totalConfigs: (result as any)[0]?.[0]?.count || 0 };
  }),
});
