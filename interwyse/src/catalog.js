// What Interwyse sells. Prices in euro cents, VAT included (as shown in the
// stores and on the site). Time is counted in seconds of recording.
//
// Prices are set for at least 70% gross margin in the worst case: everything
// used, two audio streams (call in headphones), every answer with a web
// search, sold through a store (VAT 22% and a 15% commission). Only the 200 h
// pack is below by choice: 66.7% in that case (69.9% sold on the site).

export const HOUR = 3600;

/** The free trial: from sign-up, for 14 days or until its allowance runs out. */
export const TRIAL = {
  days: 14,
  seconds: 1 * HOUR,
  answers: 20,
};

/** Monthly plans. Their allowance renews every billing period and does not carry over. */
export const PLANS = {
  base: {
    id: 'base',
    name: 'Interwyse',
    priceCents: 999,
    interval: 'month',
    seconds: 3 * HOUR,
    answers: 60,
    linkedAccounts: 10, // accounts that can share the plan, besides the owner
  },
};

/**
 * Extra packs, bought on top of a plan: recording time and «Find the answer»
 * together (20 answers per hour, like the plan). They last 12 months from
 * purchase and are used after the plan's monthly allowance. While a pack is
 * valid (bought less than 12 months ago, even if used up), the plan can be
 * shared with more linked accounts: 50 from XL, 100 with Max and Ultra.
 */
export const PACK_MONTHS = 12;
export const PACKS = Object.fromEntries(
  [
    ['pack_3h', 'S', 3, 60, 999, 10],
    ['pack_5h', 'M', 5, 100, 1599, 10],
    ['pack_10h', 'L', 10, 200, 2999, 10],
    ['pack_20h', 'XL', 20, 400, 5799, 50],
    ['pack_30h', 'XXL', 30, 600, 8599, 50],
    ['pack_50h', 'Pro', 50, 1000, 13999, 50],
    ['pack_100h', 'Max', 100, 2000, 27999, 100],
    ['pack_200h', 'Ultra', 200, 4000, 49999, 100],
  ].map(([id, name, hours, answers, priceCents, linkedAccounts]) => [id, { id, name, seconds: hours * HOUR, answers, priceCents, linkedAccounts }]),
);

/**
 * Simultaneous translation is an option chosen with the plan. When it is on,
 * every second recorded with the translation running counts double.
 */
export const TRANSLATION = { multiplier: 2 };

/** The catalog as shown to the apps. */
export function publicCatalog() {
  return {
    currency: 'EUR',
    trial: { ...TRIAL },
    plans: Object.values(PLANS),
    packs: Object.values(PACKS),
    packValidityMonths: PACK_MONTHS,
    options: {
      translation: {
        multiplier: TRANSLATION.multiplier,
        description: 'Simultaneous translation: time recorded with translation on counts double.',
      },
    },
  };
}
