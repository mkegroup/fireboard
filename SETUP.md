# Fire Ground Board: setup guide

This takes about an hour the first time. Do the steps in order.

You need accounts at: Supabase, Stripe, GitHub. All under MKE Group Inc.

---

## 1. Supabase project

1. Go to supabase.com and create a new project. Name it `fire-ground-board`. Pick the Canada (Central) region so data stays in Canada.
2. Save the database password somewhere safe. You need it in step 4.
3. Open **Project Settings > API** and copy:
   - Project URL (looks like `https://abcd1234.supabase.co`)
   - `anon` public key
   - `service_role` key (secret, never put this in the app)
4. Note the **project ref**. It's the `abcd1234` part of the URL.

### Auth settings

In **Authentication > URL Configuration**:

- Site URL: `https://fire.mkegroup.ca`
- Redirect URLs: add `https://fire.mkegroup.ca/**` and `http://localhost:8765/**`

People sign in with a 6-digit code sent to their email. No passwords, so no password resets to support.

In **Authentication > Providers > Email**:

- Email provider: on
- Confirm email: on
- Email OTP expiration: `600` seconds (10 minutes)
- Email OTP length: `6`

In **Authentication > Emails > SMTP Settings**: turn on custom SMTP. This is required, not optional. Supabase's built-in email only sends a few messages an hour, so people would stop getting codes. Send from the Fire Ground Board domain, not mkegroup.ca: mkegroup.ca also sends cold email, and that drags sign-in codes into spam. This project uses Zoho: host `smtppro.zoho.com`, port `465`, username `team@firegroundboard.ca`, password a Zoho app password (Zoho Mail > Settings > Security > App passwords), sender email `team@firegroundboard.ca`, sender name `Fire Ground Board`. In Zoho Admin > Domains > firegroundboard.ca, SPF and DKIM must both show as verified, or codes land in spam. Then in **Authentication > Rate Limits**, set "Rate limit for sending emails" to at least 100 an hour.

In **Authentication > Emails > Templates**, replace the **Magic Link** template (that's the one sign-in codes use) and the **Confirm signup** template with this. The code is what people type; the link is a backup:

```html
<h2>Your Fire Ground Board code</h2>
<p style="font-size:32px;font-weight:700;letter-spacing:6px">{{ .Token }}</p>
<p>Type this code in the app. It works for 10 minutes.</p>
<p>Didn't ask for it? Ignore this email. Nobody can sign in without the code.</p>
```

Subject for both: `{{ .Token }} is your Fire Ground Board code`

### Security settings

In **Authentication > Rate Limits**: emails sent `100` per hour, token verifications `30` per 5 minutes per IP. The defaults are fine if you're unsure.

In **Authentication > Attack Protection**: turn on **Leaked password protection** (only matters for the App Store review login). Turn on **Captcha** later if you ever see sign-up spam; you won't need it at first.

In **Project Settings > API**: leave "Expose schema" as `public` only.

Turn on **Point in time recovery** or at least daily backups (Pro plan) before your first paying department. That's your undo button if something goes wrong.

Make sure **MFA** is on for your own Supabase, Stripe, GitHub and email accounts. Those are the real keys to everything.

---

## 2. Stripe

Use **test mode** first. Switch to live mode only after a full test run (step 8).

### Product and prices

1. **Product catalog > Add product**. Name: `Fire Ground Board`.
2. Add a price: **Recurring, Monthly**, tax behaviour **exclusive** (any amount; it's only used to find the product). Since Nov 28, 2026 the billing function makes the six department plan prices itself (lookup keys `fgb_volunteer_year` and so on) the first time someone checks out.
3. Put that price's ID in `STRIPE_PRICE_MONTHLY` (and optionally `STRIPE_PRODUCT` with the product ID).
4. Copy both price IDs (`price_...`).

No minimum. A department with 3 people using the app pays for 3.

If you ever change the prices, also change `PRICING` in `web/js/config.js` so the app shows the same numbers.

Seats are counted automatically. A seat is a member who has signed in to the app. Roster-only names (people added by an officer who never made an account) are free.

### Founding department offer (optional)

**Product catalog > Coupons > New**: 50% off, duration "Once", max 20 redemptions. Add a promotion code `FOUNDING`. Departments type it at checkout. For invoice customers, apply the coupon to their subscription in the Stripe dashboard.

### Invoices

**Settings > Billing > Invoices**: add MKE Group Inc. as the business name, your HST number, and payment instructions for cheque or EFT (your bank details or mailing address). Turn on **Email finalized invoices to customers**. Departments that choose "Pay by invoice" get these emails with 30 day terms.

### Customer portal

**Settings > Billing > Customer portal**:

- Turn on: update payment method, view invoices, cancel subscription
- Turn on **switch plans**, and add both prices (monthly and yearly) so departments can switch themselves
- Turn **off**: update quantity. Seats sync on their own.
- Business info: MKE Group Inc., link to `https://mkegroup.ca/terms` and `https://mkegroup.ca/privacy` (these cover Scrub Club too)

### Tax

Turn on **Stripe Tax**, add your HST/GST registration, and set the `STRIPE_TAX=on` secret in step 4 so tax is added to card and invoice bills. Until you're registered (under $30,000 a year in sales you don't have to be), leave `STRIPE_TAX` unset and no tax is charged.

### API key

**Developers > API keys**: copy the secret key (`sk_test_...`).

The webhook comes in step 5, after the functions are live.

---

## 3. GitHub repo

1. Create a repo, for example `mkegroup/fire-ground-board`. A private repo needs GitHub Pro (about $4 US a month) to host the site. A public repo is free and safe, since no keys or secrets are in the code, but anyone could read it.
2. Get the code in. From a phone:
   - **Add file > Create new file**. Name it `.github/workflows/fireground.yml` and paste the contents of that file. Commit.
   - **Add file > Upload files**. Upload `fire-ground-board.zip`. Commit.
   - The workflow unpacks the zip into the repo and deletes it. Takes about a minute. Later updates work the same way: upload a new zip.

   From a computer, push the unzipped folder with git or GitHub Desktop instead.

### Repo secrets

**Settings > Secrets and variables > Actions > Secrets**:

| Name | Value |
|---|---|
| `SUPABASE_ACCESS_TOKEN` | Create at supabase.com/dashboard/account/tokens |
| `SUPABASE_DB_PASSWORD` | From step 1 |
| `SUPABASE_PROJECT_REF` | From step 1 |
| `RECONCILE_SECRET` | Any long random string. Run `openssl rand -hex 32` |

### Repo variables

Same page, **Variables** tab:

| Name | Value |
|---|---|
| `SUPABASE_URL` | Project URL from step 1 |
| `SUPABASE_ANON_KEY` | anon key from step 1 |
| `APP_DOMAIN` | `fire.mkegroup.ca` |

---

## 4. Deploy the backend

Set the function secrets once, from your computer. Install the Supabase CLI first (`brew install supabase/tap/supabase`).

```bash
supabase login
supabase link --project-ref YOUR_PROJECT_REF

supabase secrets set \
  STRIPE_SECRET_KEY=sk_test_... \
  STRIPE_PRICE_MONTHLY=price_... \
  STRIPE_PRICE_ANNUAL=price_... \
  APP_URL=https://fire.mkegroup.ca \
  RECONCILE_SECRET=the-same-random-string-as-github
```

`STRIPE_WEBHOOK_SECRET` gets added in step 5.

The billing and delete-account functions only answer requests from `APP_URL` and the iOS app. If you ever serve the app from another address too, add `ALLOWED_ORIGINS=https://fire.mkegroup.ca,https://other.address,capacitor://localhost`.

Add `STRIPE_TAX=on` once Stripe Tax is set up.

Then in GitHub go to **Actions > Fire Ground Board > Run workflow**. It creates every table and deploys the six functions. After this, every push redeploys on its own. Until the secrets are set, the deploy steps skip themselves with a note instead of failing.

Check it worked: in Supabase, **Table Editor** should show `departments`, `members`, `incidents` and the rest. **Edge Functions** should list `billing`, `stripe-webhook`, `dispatch`, `delete-account`, `reconcile-seats`, `notify`.

---

## 5. Stripe webhook

1. Stripe **Developers > Webhooks > Add endpoint**.
2. URL: `https://YOUR_PROJECT_REF.supabase.co/functions/v1/stripe-webhook`
3. Events:
   - `checkout.session.completed`
   - `customer.subscription.created`
   - `customer.subscription.updated`
   - `customer.subscription.deleted`
   - `customer.subscription.paused`
   - `customer.subscription.resumed`
   - `invoice.paid` (payment alerts in Admin)
   - `invoice.payment_failed`
4. Copy the signing secret (`whsec_...`) and set it:

```bash
supabase secrets set STRIPE_WEBHOOK_SECRET=whsec_...
```

The webhook is the only thing that can mark a department as paid. The app itself can't, so nobody can fake a subscription.

---

## 6. Deploy the web app

1. GitHub repo **Settings > Pages > Source: GitHub Actions**.
2. **Actions > Fire Ground Board > Run workflow**.
3. In your DNS (wherever mkegroup.ca is managed), add a CNAME record: `fire` pointing to `mkegroup.github.io`.
4. Back in **Settings > Pages**, enter `fire.mkegroup.ca` as the custom domain and tick **Enforce HTTPS** once it's available (can take up to an hour).

Every push that changes `web/` redeploys automatically. The service worker cache name changes on each deploy, so phones pick up updates the next time they open the app.

---

## 7. Maps

The map uses Google Maps (map and satellite), finds the incident pin from its address, and suggests addresses as you type when starting an incident. Directions open in Apple Maps or Google Maps. Google gives a monthly free allowance for each (about 10,000 map loads, 10,000 address lookups and 10,000 address suggestions), then charges per use. A billing account is required.

1. console.cloud.google.com > create a project `Fire Ground Board` > attach a billing account.
2. APIs & Services > Library: enable **Maps JavaScript API**, **Geocoding API** and **Places API (New)**.
3. Credentials > Create credentials > API key (the website key):
   - Application restrictions: Websites. Add `https://fire.mkegroup.ca/*`.
   - API restrictions: Maps JavaScript API, Geocoding API and Places API (New).
4. Create a second API key (the iPhone app key). Application restrictions: None (the app's pages aren't on a website address). API restrictions: the same three APIs.
5. Quotas: for each API set a daily cap (for example 2,000 a day) so a leaked key can't run up a bill. Billing > Budgets: add a $20 budget alert.
6. GitHub variable `GOOGLE_MAPS_KEY` = the website key. Codemagic `fireground` group `GOOGLE_MAPS_KEY` = the iPhone key.

---

## 8. Test the whole thing before going live

Do this in Stripe test mode with two phones or two browsers.

1. Open `https://fire.mkegroup.ca`. Enter your email, type the code from the email.
2. Create a department. You should see "Free trial, 30 days left" and the setup checklist.
3. On the second device, open the invite link from Department, Share link. Enter a different email, type the code, then just your name.
4. Start an incident. Both devices should see each other's status changes within a second or two.
5. Call a PAR. Confirm on the second device. Close it.
6. Close the incident. Check the report downloads.
7. **Department > Pay monthly by card**. Pay with card `4242 4242 4242 4242`, any future date, any CVC. You should land back in the app showing "Plan set up, billing starts in 30 days". Stripe should show quantity 2 at $10.
8. On a second test department, try **Pay yearly by invoice** with your own email. The subscription shows up in Stripe with "Send invoice" at $99.
9. Remove the second member. Within a few seconds Stripe should show quantity 1. Try rejoining with the invite code on the removed device: it should be refused until you tap **Allow back**.
10. **Manage plan, card and receipts** should open the Stripe portal, where you can switch monthly and yearly.
11. Dispatch test (optional): **Department > Dispatch connection > Show connection details**, copy the address, then run:

```bash
curl -X POST 'PASTE_ADDRESS_HERE' -H 'content-type: application/json' \
  -d '{"name":"Test call","address":"1 Main St","call_type":"Alarm"}'
```

A new incident should appear on both phones.

To test what happens when a trial runs out, run this in the Supabase SQL editor:

```sql
update departments set trial_ends_at = now() - interval '1 day' where name = 'YOUR TEST DEPT';
```

The app should go read-only with a "Your free trial has ended" banner. Active incidents can still be closed.

When everything works: switch Stripe to live mode, create the same product and prices in live mode, add the live webhook, and re-run `supabase secrets set` with the live keys.

---

## 9. Running it locally

```bash
npm run serve
```

Open `http://localhost:8765`. Without keys in `config.js` it runs in demo mode only. To point it at your real project, paste the URL and anon key into `web/js/config.js` (don't commit them; the deploy fills them in).

Demo mode is always available at `/?demo`. Use it for sales calls.

### Tests

- `npm run test:db` runs 71 security checks against a local Postgres (needs `PGHOST`, `PGPORT`, `PGPASSWORD` set). They prove one department can never see or change another department's data, members can't promote themselves, medical info stays private, and expired departments can't write.
- `npm run check:fn` type-checks the edge functions (needs Deno).

GitHub runs all of these on every push.

---

## 10. Customers on the old app

The new app doesn't use Firebase at all. Departments on the old version make a fresh account and department in the new app and invite their members with the new code.

---

## 11. Things to decide before you charge

- **Price.** One flat price per department (up to 25, 50 or 100 people with the app): $799/$999/$1,499 a year or $79/$99/$149 a month, CAD plus tax. It lives in `PLANS` in `supabase/functions/_shared/seats.ts` and `PRICING.plans` in `web/js/config.js`. To change a price, change both and change `v` on that plan in `PLANS`, which gives the Stripe lookup key a new name (old subscriptions keep their old price). The trial length is in `supabase/migrations/20261023000000_pricing.sql` and `trialDays` in config. Change them together.
- **Terms and privacy.** `web/terms.html` and `web/privacy.html` are written for MKE Group Inc. in Ontario. Have a lawyer read them once. Pay attention to the safety disclaimer: this is an aid to accountability, not a replacement for a department's own PAR procedure.
- **Pilot first.** Run one real department (Combermere or similar) for a few weeks of real calls before selling to anyone else.

---

## 12. iPhone app

The iPhone app is the same app wrapped with Capacitor, built in the cloud by Codemagic (no Mac needed). Push alerts go straight from Supabase to Apple. No OneSignal, no Firebase. Listing text, privacy answers and review notes are in `APPSTORE.md`.

1. **Apple App ID.** developer.apple.com > Certificates, IDs & Profiles > Identifiers > +. App IDs, App. Description `Fire Ground Board`, explicit Bundle ID `ca.mkegroup.fireground`. Tick **Push Notifications**. Register.
2. **Push key.** Make a separate key for Fire Ground: Keys > +, tick Apple Push Notifications service (APNs), download the .p8 (only shown once). Note the Key ID and your Team ID (top right of the developer site).
3. **Supabase secrets:** `APNS_KEY` (open the .p8 in TextEdit and paste everything), `APNS_KEY_ID`, `APNS_TEAM_ID`.
4. **App Store Connect.** Apps > + > New App. iOS, name `Fire Ground Board`, Bundle ID `ca.mkegroup.fireground`, SKU `fireground`. Then App Information: copy the **Apple ID** number.
5. **Codemagic.** Add application > GitHub > `mkegroup/fireboard` > use `codemagic.yaml`.
   - Team settings > Integrations: the App Store Connect key name must match `Fire Ground` in `codemagic.yaml`.
   - Environment variables, group `fireground`: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `APP_STORE_APPLE_ID`, and `CERTIFICATE_PRIVATE_KEY` (Fire Ground's own signing key).
   - Start a build of **Fire Ground iOS to TestFlight**. About 15 minutes.
6. **TestFlight.** Install from the TestFlight app. Sign in, allow alerts, and have someone start an incident from the website. Your phone should buzz.
7. **App Store review account.** Supabase > Authentication > Users > Add user > Create new user, email `appreview@mkegroup.ca`, a password, tick Auto Confirm. On fire.mkegroup.ca use Password sign-in, create `App Review FD`, start one incident. Then in SQL Editor: `update departments set subscription_status = 'active' where name = 'App Review FD';`
8. **Submit.** Fill the listing from `APPSTORE.md`, upload the 6 screenshots, answer App Privacy, add the review account and notes, pick the build, Submit for Review.

---

## 13. Connections (dispatch email, group chat, calendar)

Owners find these under **Department > Connections**.

### Dispatch email

Each department gets a private address like `k7m2x9q4ab3d@calls.yourdomain.com`. Pages forwarded there start an incident with the address, call type and trucks filled in.

It runs on Cloudflare Email Routing, which is free and instant.

1. Buy a short domain just for this on Cloudflare (Domain Registration), for example `firegroundboard.com`. About $10 a year. A separate domain keeps your mkegroup.ca email untouched.
2. In that domain, open **Email > Email Routing** and turn it on. Cloudflare adds the DNS records itself.
3. Open **Workers & Pages > Create > Worker**. Name it `fgb-calls`. Paste the code from `integrations/cloudflare-email-worker.js` and deploy.
4. In the worker's **Settings > Variables and Secrets**, add:
   - `FN_URL`: `https://YOUR_PROJECT_REF.supabase.co/functions/v1/inbound-email`
   - `SECRET`: any long random string
5. Back in **Email Routing > Routing rules**, set the **Catch-all** rule to **Send to a Worker**, `fgb-calls`.
6. In Supabase **Edge Functions > Secrets**, add `INBOUND_SECRET` with the same random string.
7. GitHub repo > Settings > Secrets and variables > Actions > Variables > New variable: `INBOX_DOMAIN` = the domain (for example `firegroundboard.com`). Add the same in Codemagic's `fireground` group. Re-run the workflow.

**Or with Zoho Mail** (domain bought anywhere, mail hosted in your Zoho account):

1. Add the domain to Zoho Mail (Admin Console > Domains > Add) and put Zoho's TXT, MX and SPF records in your registrar's DNS.
2. Make a mailbox on it, for example `calls@yourdomain`, and set it as the domain's **Catch-all Address** (Admin Console > Domains > your domain > Catch-all Address).
3. Signed in as `calls@`, open **Settings > Developer Space > Outgoing Webhooks > Add new configuration**, entity **Mail**, full data, condition **To contains @yourdomain** (or tag the mail with a filter and use Tagged emails). Webhook URL:
   `https://YOUR_PROJECT_REF.supabase.co/functions/v1/inbound-email?key=YOUR_INBOUND_SECRET`
4. Supabase secret `INBOUND_SECRET` and the `INBOX_DOMAIN` variable as in steps 6 and 7 above.

**Or with a mailbox you already have** (no new domain, nothing to buy):

1. Pick one existing mailbox just for this, for example `pages@mkegroup.ca`. Each department's address becomes `pages+<code>@mkegroup.ca`, and Zoho delivers plus addresses to that mailbox. Check first: send an email to `pages+test@mkegroup.ca` and make sure it lands there.
2. Signed in as that mailbox, add the outgoing webhook as in step 3 above, with the condition **To contains pages+**.
3. Set `INBOX_DOMAIN` to the mailbox itself, `pages@mkegroup.ca`, in GitHub and Codemagic. The app sees the `@` and builds the plus addresses.

Mail to that mailbox without a department code is ignored by the function.

Zoho only puts the To and Cc addresses in its webhook, so a page sent to the department address as Bcc won't be matched. Cloudflare doesn't have that limit.

Test: on Connections, copy your address and send it an email like `CALL: STRUCTURE FIRE ADDR: 1 MAIN ST`. A call should start within seconds and show under Recent dispatch messages.

### Group chat

Nothing to set up on your side. An owner pastes a Slack, Teams, Discord or Google Chat webhook link and taps Send a test message.

### Training calendar

Nothing to set up. Owners copy the link or tap Add to Google Calendar.

---

## 14. Admin (your console)

Admin shows money, sign-ups, departments, people and everything that happened, and buzzes your iPhone for the things that matter. Only accounts listed as platform admins can open it.

1. Sign in to fire.mkegroup.ca once with your own email.
2. Supabase > SQL Editor, run (with your email):
   `insert into public.platform_admins(user_id) select id from auth.users where email = 'you@example.com';`
3. Reload. Admin shows under Me (phone) and in the side menu (computer).
4. Sign in to the iPhone app with the same email and allow alerts. Admin > Alerts > Send a test alert.

Optional: add the Supabase secret `ADMIN_WEBHOOK_URL` with a Slack or Discord webhook to get the same alerts in a channel.

---

## 15. Languages

The app comes in English, French and Spanish. It picks the phone's language, and anyone can change it under Me > Language. Push alerts follow each person's choice.

Translations live in `tools/translations.py`. Edit a line there, run `python3 tools/translations.py`, and upload. Have a francophone firefighter read the French once: fire service words vary by region.

The privacy and terms pages are English only for now. Quebec's language law (Bill 96) expects French versions before you sign Quebec departments.

## 16. Importing from a spreadsheet

Officers can bring in existing records instead of typing them:

- Records, tap the upload arrow (next to export). Pick Roster, Certifications, Training, Equipment or Trucks.
- Department, Trucks, Import does the same for apparatus.
- Each one has a template (CSV with the right headings and two example rows). Fill it in Excel, Numbers or Google Sheets, then choose the saved CSV file or copy the cells and paste them.
- Headings don't have to match exactly. Common English, French and Spanish names work (Name, Nom, Nombre, Qty, Quantité...).
- Dates can be 2026-03-05, 3/5/2026, Mar 5 2026 or an Excel date number.
- Every row is checked first. You see what will be added and why any row is skipped before anything is saved.
- Roster rows with a name already on the roster fill in that person's blank details instead of adding them twice.
- Up to 500 rows per import call; bigger files are sent in batches automatically.

Requires migration `20261113000000_imports.sql` (applied by the GitHub action).

## 17. Seats

The owner picks how many people to pay for, before checkout and any time after with **Plan > Change seats**.

- Billing is the larger of the seats they chose and the people actually signed in, never more than 20.
- If more people join than they chose, those people get in right away (nobody is ever locked out), a seat is added, and the owner gets a push alert.
- More seats are prorated onto the next bill. Fewer seats take effect on the next bill, no mid-period refund. They can't go below the number of people signed in.
- Custom deals (a price that isn't one of the two standard prices, or metadata `seats=fixed`) are never touched.

In Stripe, **Settings > Billing > Customer portal > Subscriptions**: turn **off** "Customers can change quantity" so seats only change from the Plan page. Switching monthly and yearly can stay on.

Requires migration `20261114000000_seats.sql` (applied by the GitHub action).

## 18. Emails to chiefs, and call alerts on Android and computers

**Emails.** Department owners get short emails from team@firegroundboard.ca: welcome with setup steps, trial ends in 3 days, trial ends tomorrow, trial ended, seat added, payment failed. Each goes out once. Replies land in your inbox.

Supabase > Edge Functions > Secrets:
- `SMTP_HOST` = `smtppro.zoho.com`
- `SMTP_USER` = `team@firegroundboard.ca`
- `SMTP_PASS` = a Zoho app password for that mailbox (the same one as the sign-in codes is fine)

Optional: `SMTP_PORT` (default 465), `MAIL_FROM` (default `Fire Ground Board <SMTP_USER>`).

**Browser call alerts.** Android phones and computers can get the same new call, PAR, Missing, chat and seat alerts as the iPhone app, even with the page closed. People tap "Turn on call alerts" on the home screen or in Me. iPhone Safari can't, so iPhone users use the App Store app.

Supabase > Edge Functions > Secrets:
- `VAPID_PUBLIC_KEY` = the same value as `WEB_PUSH_KEY` in `web/js/config.js`
- `VAPID_PRIVATE_KEY` = its private half (keep it secret; if it's ever lost, generate a new pair and update both)
- `VAPID_SUBJECT` = `mailto:hello@mkegroup.ca`

## 19. New people need approval

Off by default. An owner or officer turns it on in **Department > Invite your crew**. Then anyone who uses the invite code waits as pending: they see nothing and use no seat. Owners and officers get a push, and owners get an email with the person's name and email. Approve or decline in Department. Declined people can't ask again unless an officer uses "Allow back". Requires migration `20261118000000_join_approval.sql`.

On the iPhone app build that's in review, a pending person lands back on the join screen; trying again shows "waiting for an officer to approve". The next app build shows a proper waiting screen.
