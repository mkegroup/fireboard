// Fill these in from Supabase > Project Settings > API.
// The anon key is safe to ship in the app: row level security protects the data.
export const CONFIG = {
  SUPABASE_URL: "",
  SUPABASE_ANON_KEY: "",

  APP_URL: "https://fire.mkegroup.ca",
  SUPPORT_EMAIL: "team@firegroundboard.ca",
  // Members text R (or call) this number to respond without the app. It knows them by the cell on the roster.
  RESPOND_PHONE: "(343) 505-3473",
  RESPOND_TEL: "+13435053473",
  // The App Store link once the iPhone app is live. Empty hides the "Get the iPhone app" card.
  APP_STORE_URL: "https://apps.apple.com/app/fire-ground-board/id6833654518",
  META_PIXEL_ID: "2678746722562802", // Meta Events Manager dataset ID; empty = no pixel
  VERSION: "3.0.3",

  // Pricing shown on the website (never in the iPhone app). One flat price per department, by size.
  // The real prices live in Stripe; keep these in sync with PLANS in supabase/functions/_shared/seats.ts.
  PRICING: {
    plans: [
      { key: "volunteer", name: "Volunteer", max: 25, year: 799, month: 79 },
      { key: "department", name: "Department", max: 50, year: 1299, month: 129 },
      { key: "large", name: "Large", max: 100, year: 1999, month: 199 },
    ],
    currency: "CAD",
    trialDays: 30,
    quoteFrom: 101, // more people than the largest plan: custom quote
    foundingUntil: "2027-03-31", // sign up by then and the price is locked for 3 years
    taxNote: "plus tax",
  },

  // Dispatch email. Either a domain (each department gets <code>@<domain>, needs a catch-all)
  // or one mailbox you already have, like "pages@mkegroup.ca" (each department gets
  // pages+<code>@mkegroup.ca, no new domain needed). Empty until set up (SETUP.md, "Dispatch email").
  INBOX_DOMAIN: "",
  // Public key for call alerts in browsers (Android, computers). Safe to share.
  // Its private half is the VAPID_PRIVATE_KEY secret in Supabase.
  WEB_PUSH_KEY: "BCfdI0UroBa1a92aXpAVDBIa_EpZR0TgfGcieGhvngH4ofZpJzD9Rx3iJZUPgoMq2S9Y5Xn6QVvjN3-NHsmq53w",

  // Google Maps (map, satellite, address lookup). Browser key from Google Cloud,
  // restricted to your site. Filled in by the deploy from the GitHub variable
  // GOOGLE_MAPS_KEY, and by Codemagic for the iPhone app.
  GOOGLE_MAPS_KEY: "",
};

export const IS_NATIVE = typeof window !== "undefined" && !!window.Capacitor?.isNativePlatform?.();
// Keys pasted into build settings sometimes carry a trailing space or line break. Live updates reject that.
CONFIG.SUPABASE_ANON_KEY = String(CONFIG.SUPABASE_ANON_KEY || "").replace(/\s+/g, "");
CONFIG.SUPABASE_URL = String(CONFIG.SUPABASE_URL || "").trim();
export const HAS_BACKEND = !!(CONFIG.SUPABASE_URL && CONFIG.SUPABASE_ANON_KEY);
