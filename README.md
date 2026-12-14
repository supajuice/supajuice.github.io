# Supa Juice orders

> **Setting this up for yourself, without any coding?** Follow **[SETUP-GUIDE.md](SETUP-GUIDE.md)**. It needs only a web browser.

Orders and invoices for a one-product energy gel business.

- Customers order from a page linked in the Instagram bio, see the bank details and get an invoice number. The invoice is also emailed to them as a PDF.
- Greg can also enter an order himself when someone sends a DM, then paste the invoice into the chat. If he adds their email, they get the PDF too.
- Payment is by bank transfer. Greg checks his bank statement and marks the order paid. The paid invoice is emailed automatically, and he can paste it into the DM as well.
- Everything is stored in a Google Sheet. No monthly cost.

```
Instagram bio  ->  Order page (GitHub Pages)  ->  Apps Script web app  ->  Google Sheet
                   Greg's page (GitHub Pages) ->  (same web app, needs the admin key)
```

| File | What it is |
| --- | --- |
| `docs/index.html` | The shop page customers use: the label hero, how to use, and the order form |
| `docs/shop.css` | The shop page's look (brand colours, label hero). `app.css` is shared with Greg's page |
| `docs/img/` | The shop page photo (`gels.jpg`) and the link preview picture (`share.jpg`) |
| `docs/img/gels/` | Cut-out photos of the real pouches, one per flavour (360 and 720 pixels wide), shown on the flavour cards and beside each flavour when ordering. A new flavour needs a `gel-<flavour>-360.webp` and `-720.webp` here, and its name added to `pouchPhotos()` in `order.js` |
| `docs/orderstrialpage/` | A trial copy of the shop page, at `/orderstrialpage/`, for trying out changes. Its page, styles and scripts are its own copies, so changing them never touches the real page. It shares `docs/img/`, `docs/fonts/` and `config.js`. It is a **demo** (`demo.js`): it shows the live prices and collection times, but placing an order creates nothing, sends no email and saves nothing. Hidden from search engines and not linked from anywhere |
| `docs/subscribe.html` | Monthly subscriptions: the questions, the boxes, signing up, and each subscriber's manage page (`subscribe.js`, `subscribe.css`) |
| `docs/admin.html` | Greg's page: orders, new DM order, subscriptions, reviews, settings |
| `docs/config.js` | The one file you edit on the website side: the web app address |
| `apps-script/Code.gs` | The backend. Pasted into the Google Sheet's script editor |
| `apps-script/appsscript.json` | Time zone and web app defaults (optional, see step 4) |
| `tests/` | Automated tests, and a fake service for trying the pages locally |

## Set up (about 20 minutes)

You need a Google account and a GitHub account. For now everything runs under yours. Moving it to Greg's accounts later is covered at the end.

### Part 1: the Google Sheet and script

1. Go to [sheets.new](https://sheets.new) and name the sheet **Supa Juice Orders**.
2. Open **Extensions > Apps Script**.
3. Delete what is in `Code.gs`, paste in the whole of `apps-script/Code.gs`, and save.
4. Set the time zone, so order times are Cape Town times. Click the gear (**Project Settings**), tick **Show "appsscript.json" manifest file in editor**, go back to the editor, open `appsscript.json`, replace its contents with `apps-script/appsscript.json`, and save.
5. In the function list at the top choose **setup** and click **Run**.
   - Google asks for permission the first time. Choose your account, then **Advanced**, then **Go to (project name) (unsafe)**, then **Allow**. This is your own script. It needs the sheet, and permission to send the order alert email.
   - When it finishes, open the **Execution log** at the bottom. The line `Admin key: ...` is Greg's password for his page. Copy it somewhere safe. You can show it again by running `showAdminKey`.
   - Two tabs now exist in the sheet: **Orders** and **Settings**.
6. Click **Deploy > New deployment**. Click the gear next to "Select type" and choose **Web app**. Set:
   - Execute as: **Me**
   - Who has access: **Anyone** (not "Anyone with Google account": customers are not signed in)
   
   Click **Deploy** and copy the **Web app URL**. It ends in `/exec`.
7. Check it: open that URL in a browser tab. You should see `{"ok":true,"service":"orders"}`. If you see a Google sign-in page instead, "Who has access" is not set to Anyone.

### Part 2: the website on GitHub Pages

1. Open `docs/config.js`. Paste the web app URL between the quotes after `endpoint:`. Optionally put Greg's Instagram handle (without the @) after `instagram:`; the order page shows it as a "send us a DM" fallback when something goes wrong.
2. Create a GitHub repository, for example `supa-juice`. It has to be public for free GitHub Pages. Nothing secret is in it: the web app address is public by design, and the admin key is never stored in the code.
3. Push this folder to it:
   ```
   git init
   git add .
   git commit -m "Supa Juice orders"
   git branch -M main
   git remote add origin https://github.com/YOUR-NAME/supa-juice.git
   git push -u origin main
   ```
4. On GitHub open **Settings > Pages**. Under **Build and deployment** choose **Deploy from a branch**, pick branch `main` and folder `/docs`, and save. After a minute the site is live at `https://YOUR-NAME.github.io/supa-juice/`.

### Part 3: Greg's first run

1. Open Greg's private link on his phone. It is the site address plus `admin.html#` plus the admin key:

   `https://YOUR-NAME.github.io/supa-juice/admin.html#PASTE-THE-ADMIN-KEY-HERE`

   The page remembers the key on that phone and removes it from the address bar. Save the full link as a bookmark: it always works, even if the phone clears the page's memory. Treat the link like a password.

   A home screen icon works too, but on an iPhone the icon keeps its own separate memory, so the first time it asks for the key: paste it in once.
2. Open **Settings**. Fill in the price, the delivery fee (0 for free), the bank details and the email address for new-order alerts. Save. You will see "Settings saved. Your order page is open."
   - Until the price and the bank name, account holder and account number are set, the order page shows "Ordering opens soon".
   - The Settings screen also shows the order page link to put in the Instagram bio.

### Part 4: test it before the bio link goes live

I could not test against a live Google deployment from here, so please do this once.

1. On a phone, open the order page from inside Instagram (send the link to yourself in a DM and tap it). Instagram's built-in browser is the strictest place it will run.
2. Place a test order for yourself. You should see an invoice number such as SJ-0001 and the bank details.
3. Open Greg's page. The order is under **Awaiting payment**. Try **Mark paid**, **Copy invoice**, **Mark delivered**.
4. Create a DM order from the **New order** tab, then copy its invoice.
5. Clean up. In the sheet, delete the test rows in the **Orders** tab (keep the header row). In the script editor run `resetNumbering`. The next real order is SJ-0001.
6. Put the order page link in the Instagram bio.

If step 2 shows "We could not load the order form", see the troubleshooting table below.

## Greg's cheat sheet

**A delivery request comes in from the order page.** Delivery fees depend on the address, so a delivery order arrives under **New requests** and you get an alert email. The customer has an order number but no bank details yet, and nothing to pay. Check the address, type the **Delivery fee for this address** (it starts at your usual fee), and tap **Accept and email invoice**. The order moves to **Awaiting payment** and the customer is emailed the invoice PDF with the bank details. If you cannot do it, tap **More > Decline**, add a reason if you like, and the customer is emailed. **Edit** lets you fix the request first.

**An order to collect comes in.** The customer picked a day and time from your collection hours, and the card shows it (for example **Collect Thu 29 Oct, 17:00**). Collection has no fee to work out, so it goes straight to **Awaiting payment** and the customer gets the invoice with the bank details immediately. When you mark it paid, the paid invoice email also carries a **calendar invite** for the collection time, which works with Apple, Google and Outlook calendars.

**Fixed delivery fee instead.** Untick **Settings > Confirm the delivery fee for each order**. Delivery orders then go straight to **Awaiting payment** with the usual fee, as before.

**An order comes in by DM.** Open **New order** and tap **Collect** or **Get delivered**, just like on the order page. Enter the quantity and the customer's name (the rest is optional), and tap **Create order**. Tap **Copy invoice** and paste it into the DM. It has the bank details and the reference. If you filled in their email, the PDF is emailed as well.

**Money arrives.** Find the invoice number in the bank statement reference. In the app tap **Mark paid** on that order, then **Yes, mark paid**. If the order has an email address, the paid invoice PDF is emailed straight away. The order moves to **Paid** with a **Copy invoice** button, so you can paste the paid invoice into the DM too.

**A photo on the order page.** **Settings > Order page photo > Add photo** and pick one from the phone. It is made smaller on the phone first, then shows above the order form. **Replace photo** swaps it, **Remove photo** takes it off. Add a short description for customers who use a screen reader.

**Customer cannot find the email.** Tap **More** on the order, then **Email invoice**. It sends the invoice as it is now: unpaid with bank details, or paid. The order shows when the invoice was last emailed. To add or fix an email address, edit the **Email** column in the sheet.

**Delivered.** Tap **Mark delivered** on the order under **Paid**. Tap an address to open it in Maps and a phone number to call.

**Collection.** The order page always opens with two buttons, **Collect** and **Get delivered**, and shows the rest of the form once the customer picks one. Customers who collect choose a day and a time. Set these in **Settings > Collection**: the **Collection place** (for example Sea Point), the **usual times** (for example 17:00 to 19:00), the **length of each time** (15, 30 or 60 minutes), how many **customers per time**, and the **dates and times**: tap a date on the calendar of the next 30 days (from tomorrow), then set **From** and **To** for each time you are there that day. **+ Add another time** adds more, for example 07:00 to 08:00 and 17:00 to 19:00. Customers pick a time inside them, one length apart, and the line under the times shows which. Dates with times are filled in black, and **Use on all dates with times** copies a date's times to the others. Add new dates as the weeks go by: the Orders tab warns you when only a few are left, and customers cannot collect once they run out. A time that is full disappears from the order page, and a cancelled order frees its time again. Collection orders have no delivery fee and no address, and the button reads **Mark collected**. For a DM order, tap **Collect** and, if you like, pick a day and time. You see every time on your collection dates, with full ones marked **(full)**, and you can still book them.

**Flavours.** Customers choose how many **Orange** and how many **Cranberry** gels they want (they can mix). Together they make the order's quantity, so the minimum order counts both. Each order shows its flavours, and they are on the alert email, the invoice and the hand-over list. The **Orders** tab of the sheet has an **Orange** and a **Cranberry** column. To see how many of each to make, open **Gels per week**: each week shows the total per flavour, and orders placed before flavours existed are counted as "no flavour chosen". A DM order needs its flavours too. When editing an order, the flavours must add up to the quantity (or leave them all at 0). To add a flavour later, add it to the end of `FLAVOURS` near the top of `Code.gs`, give it a colour in `docs/app.css`, and run `setup` again.

**Settings.** Each part of **Settings** folds open: tap a heading to see its settings. One **Save settings** button at the bottom saves them all. Addresses open in Google Maps with "South Africa" added, so there is no area to set.

**Moving a collection.** Before payment, tap **Edit** and change the date or time. After payment, tap **More > Change collection time**: the customer is emailed an updated invite that moves the event in their calendar. Cancelling a paid collection emails a cancellation that removes it.

**Changing an order.** Tap **Edit** on an order under **Awaiting payment**. Everything can be changed: name, email, contact, quantity, collection, address, notes, and the price and delivery fee for that order (for example a discount). The invoice number stays the same and the total is worked out again. Leave **Email the updated invoice** ticked to send the customer the new PDF. Paid orders cannot be edited: tap **More > Undo paid** first.

**Several orders at once.** Tick the box next to each order, or **Select all**, and a bar appears at the bottom with what suits that list: **Mark paid**, **Mark delivered** or **collected**, **Email invoices**, **Send a message**, **Cancel**, **Decline** or **Reopen**. It always asks first and shows how many orders and the total. Orders that could not be changed (for example, paid on another phone) stay ticked with the reason. Up to 50 at a time.

**Parcel dropped at the courier.** Under **Paid**, a delivery order (to the door or a Pudo locker) has a **Dropped at courier** button. Tap it once the parcel is with The Courier Guy or in the Pudo locker, then **Yes, email them**. The customer gets an email that their order is on its way, and the order shows **At courier** until you tap **Mark delivered**. It is only emailed once, even if you tap it again. Tapped by mistake? **More > Undo dropped at courier** (no email). Dropping off several at once: tick them and use **Dropped at courier** in the bar. The date is kept in the Orders tab under **At courier on**.

**Hand-over list.** Under **Paid**, tick the orders and tap **Copy hand-over list**: names, quantities, addresses or collection times, contacts and notes, ready to paste into WhatsApp for a driver.

**Send a message.** Tick orders and tap **Send a message** to email your own note, for example "Collections move to 18:00 today". Each email starts with "Hi" and the customer's name, and replies come to you. Orders without an email address are left out.

**Collections.** The **Collections** list shows every collection still to hand over, by day and time, with Today and Tomorrow marked. Ones from earlier days that were not marked collected are listed first.

**Search.** Type a name, invoice number, phone number or email in the box above the lists. It searches every list.

**Emails per day.** Google lets the shop send about 100 emails a day. The Orders tab warns you when fewer than 10 are left, and a bulk action that would need more than are left is held back.

**Mistakes.** Tap **More** on an order: **Undo paid**, **Undo delivered**, **Cancel order**. A cancelled order can be reopened.

**Underpaid.** Partial payments are not tracked. Leave the order under **Awaiting payment** until the full amount arrives.

| Status | Meaning | Next step |
| --- | --- | --- |
| New request | A delivery order waiting for you to set the fee | Accept with a fee, Edit, or Decline |
| Awaiting payment | Ordered, no money yet | Mark paid, or Cancel |
| Paid | Money received | Mark delivered |
| Delivered | Done | None |
| Cancelled | Will not happen | Reopen if needed |

## Changing things later

- **Price, delivery fee, bank details, brand, alert email:** the **Settings** tab on Greg's page. Orders already placed keep the price they were placed at.
- **The same settings in the sheet:** the **Settings** tab of the Google Sheet works too. The page is safer because it checks what you type.
- **Changing `Code.gs`:** paste the new code, save, and run `setup` once more (it keeps your settings, key and orders, and adds any new columns). Then choose **Deploy > Manage deployments**, click the pencil, set **Version** to **New version**, and **Deploy**. The web app address stays the same. Without this step the live service keeps running the old code. If Google asks for permission again, allow it as in Part 1.
- **If the admin key leaks or Greg loses his phone:** run `rotateAdminKey` in the script editor. The old link stops working. Give Greg the new key and link.
- **The read-only key for the insights dashboard** (`READ_KEY`): made with `makeReadKey`, which logs it. It only opens the `insights` action: the orders without any customer names, emails, phone numbers, addresses or notes, and it can't change anything. It goes in the `supajuice/secretinsights` repo as the `ORDERS_READ_KEY` secret. If it leaks, run `rotateReadKey` and update that secret.
- **Invoice prefix:** `SJ` by default, changeable in Settings. Numbers always continue; a number is never reused, even if you delete rows.

## Subscriptions (subscribe.html)

Customers answer six quick questions (what they do, any event and how far out, sessions over an hour a week, their longest session, how they fuel now). The page suggests a box: **Supa 10, 15, 25 or 40** gels a month. They can pick another, choose flavours and delivery, and pay for the first box on Paystack's page.

- **Prices** are set on the admin page under **Settings > Subscription plans** (`sub_plans`, for example `10 22, 15 21, 25 20, 40 19`: gels a month, then the price of one gel). Delivery is as for any order: free from the free delivery number, otherwise the Pudo locker or Courier Guy price. Discount codes don't apply. Blank stops new subscriptions. Subscribers keep their price until they change box.
- **Each month**, on the day they started (days after the 28th use the 28th), a daily run at about 09:00 (`sendSubscriptionBoxes`, made by `setup`) makes that month's box as an order (shown as **Subscription box** under Orders, with the subscription in the notes) and emails the customer **your box is ready, tap to pay**. Nothing is charged automatically. Once they pay, you get the usual **Paid order ..., ready to pack** email. A box nobody paid for is cancelled when the next one is made.
- **Collecting subscribers** don't pick a time: their box notes say to arrange one with them.
- **Managing:** every box email has a private link (`subscribe.html#manage=...`) where the customer can pay the box that is due, change box size or flavours (a box not paid yet is swapped for one with the change), set a race date, skip a box, pause for 1 to 3 months or until they restart, or cancel. You are emailed about each change.
- **Race month:** with a race date, the box before the race suggests the next box up, with a one-tap link. It never upgrades by itself.
- **The admin page** has a **Subs** tab: everyone subscribed, their box, flavours, delivery, next box, race and answers, with Skip, Pause, Resume and Cancel. The **Subscriptions** tab of the sheet holds the same, one row per subscription. Leave its **Token** column alone: it is the customer's private link.

To switch it on after updating `Code.gs`: paste it, run `setup` once (it adds the Subscriptions tab and the 09:00 daily run), then deploy a **New version** (see "Changing things later").

## Paying: on the website only

With card payments switched on (`PAYSTACK_SECRET_KEY`), customers pay on the website and nowhere else: by card, Apple Pay or Google Pay on Paystack's page. Paystack is asked for those channels only, so **Instant EFT is not offered**, and no bank details appear on the confirmation screen or on unpaid invoices (they carry a **Pay online** link instead). Bank transfer only comes back if the Paystack key is ever removed, so orders never get stuck.

## Fixed Pudo locker prices

In **Settings > Price and delivery**, **Pudo locker prices** sets what a Pudo locker costs by the number of sachets, for example `15 90, 40 120`: up to 15 sachets R90, 16 to 40 R120. These orders are charged straight away and the customer gets the invoice with the bank details at once. The locker button on the order page shows the lowest price ("From R90"). Bigger orders arrive under **New requests** for you to set the fee, like door deliveries. Leave it blank to confirm every locker fee yourself.

## Delivery fees with Pudo

Customers choose **Collect**, **To your door** or **To a Pudo locker**. The fee is worked out on the spot, so delivery orders no longer wait for Greg to set a fee.

How the fee is worked out:
1. The sachets go in the smallest box that holds them: Extra Small (60x17x8 cm) up to 12, Small (60x41x8 cm) up to 24, Medium (60x41x19 cm) up to 72. A box is never filled past Pudo's weight limit (2, 5 and 10 kg, less 250 g for the box), using the sachet weight in Settings (130 g).
2. Pudo charges by box size, the same anywhere in South Africa. Greg drops the box at a Pudo locker and it goes **locker to door** or **locker to locker**.
3. Fee = box cost + Pudo price, rounded up to the next rand. Customers see one "Delivery" amount. Collection orders pay the box cost as the collection fee (untick **Collection orders pay for their box** to keep collection free).

Starting prices (The Courier Guy, August 2026): boxes R6 / R15 / R18; locker to locker R49 / R59 / R69; locker to door R83.94 (Small) and R115.81 (Medium). Pudo did not publish an Extra Small locker-to-door price, so it starts at the Small price. **Check these in the Pudo / The Courier Guy app and correct them under Settings > Delivery with Pudo.**

Greg's new-order email says which box to pack and how to send it. Orders bigger than the Medium box are turned away with "send us a DM". Untick **Work out delivery fees from the box and Pudo price** to go back to the single delivery fee.

## Asking customers for reviews

The **Reviews** tab on Greg's page lists everyone with a paid or delivered order, sorted into **Not asked**, **Asked** (no review yet), **Reviewed** and **Opted out**. Tick people, optionally add a promo code, press **Preview email**, then **Send**.

- **The email** asks "How were your gels?" with five stars. Each star opens the review page (supajuice.co.za/feedback/) with those stars and the customer's email already filled in. The email is after `#` in the link, so it never reaches a server, and the page takes it out of the address straight away.
- **The words can be changed** on the tab before sending: the subject, heading, message and the line above the promo code. `{name}` becomes each person's first name and `{brand}` the shop's name. The changes are remembered on that phone; **Reset to the usual words** puts them back. The five stars, the button and the "Don't ask me for reviews again" link are always added.
- **Promo codes:** none, one code for everyone ticked, or a different code per person. The code is only written into the email. It must already be set up and switched on under **Settings > Discount codes**, and allowed for those emails if it is limited to named customers.
- **Who was asked** is kept in a **Review requests** tab in this Sheet (made the first time an email is sent): when, who, which order, which code.
- **Who has reviewed** is read from the **Supa Juice Feedback** Sheet. It is only read, never changed.
- **Stopping:** every email has a "Don't ask me for reviews again" link. After that, that person shows as **Opted out** and can't be emailed again from the tab (POPIA).
- The emails count towards Google's daily limit of about 100, shared with invoices. The tab shows how many are left. At most 40 per press of Send.

**Setting it up (once, from the shop account):**
1. Paste the new `Code.gs` into the order Sheet's Apps Script and **Save**.
2. **Project Settings > Script Properties > Add script property:** `FEEDBACK_SHEET_ID`, value: the Supa Juice Feedback Sheet's address (copy it from the browser).
3. In the editor choose **checkReviews** and **Run**. Allow the new permission (it now reads the Feedback Sheet). The log says how many people have reviewed.
4. **Deploy > Manage deployments >** pencil **> Version: New version > Deploy.**

## Door delivery priced by The Courier Guy

When it is switched on, a customer who picks **To your door** types their address in parts (street, flat or complex, suburb, city, postal code, province). As soon as it is filled in, the order page asks The Courier Guy for the price and shows it like a checkout's shipping method: **The Courier Guy · Economy, to your door in 3 to 5 working days, R90**. It always shows that range, never the courier's own date, because the courier's date leaves out the time to make the batch (change it in `DOOR_DAYS` at the top of `docs/order.js`). The price is added to the total, the order goes straight to **Awaiting payment**, and the customer pays on the page by card, Apple Pay or Google Pay. No unpaid invoice is emailed and nobody has to wait for you to set a fee.

- **The price** is The Courier Guy's cheapest parcel rate for that address (its "Flyer" courier-bag services are skipped, because the price is worked out for a box), plus **Settings > Door delivery with The Courier Guy > Add to every Courier Guy price** (for example the box and packing), rounded up to the next rand. The parcel is the smallest box from **Settings > Delivery with Pudo** that holds the gels, weighing the gels (sachet weight in Settings) plus 250 g for the box.
- **The address parcels leave from** is **Address parcels leave from** in the same settings (street, suburb, city, postal code). Leave it blank to use your **Collection address (private)**.
- **Your new-order email** says which Courier Guy service was quoted and what it costs you, so you can book it in The Courier Guy portal once the order is paid.
- **If The Courier Guy can't price an address** (a typo, or their service is down), the customer is told and can still order. The order arrives under **New requests**, as before: set the fee and accept it, and the invoice email has a **Pay by card** link.
- A price is kept for 30 minutes, so the customer is charged what they saw. If it changed in the meantime, they are shown the new price before anything is charged.
- Pudo lockers and collection work as before.

**Setting it up (once):**
1. Log in to The Courier Guy portal (portal.thecourierguy.co.za) and open **Integrations > API keys > Create API key**. Copy the key straight away: it is shown once. Never put it in the website files.
2. In Apps Script, click the gear (**Project Settings**). Under **Script properties**, **Add script property**: `COURIER_API_KEY`, value: the key. **Save script properties**.
3. The API address is `https://api.portal.thecourierguy.co.za` (keys from the portal only work there). Only if The Courier Guy gives you a different one: add `COURIER_API_HOST` with that address.
4. Paste the new `Code.gs`, run `setup` once, and deploy a **New version** (see "Changing things later").
5. On the admin page, open **Settings > Door delivery with The Courier Guy** and check **Address parcels leave from**. Save.
6. Try it: on the order page choose **To your door**, enter a real address and check the price matches The Courier Guy portal for the same parcel.

To switch it off, delete the `COURIER_API_KEY` property. Door orders go back to waiting for you to set the fee.

## Card payments (Paystack)

Every order can be paid by card, Apple Pay or instant EFT on Paystack's secure page: collection, Pudo locker and door delivery. When they come back, the order turns **Paid** by itself and they get the paid invoice (and, for a collection, the calendar invite). Bank transfer stays as the other option, folded away under **Prefer to pay by bank transfer?**.

- **Your new-order email waits for the payment.** With card payments on, you are emailed **Paid order SJ-..., ready to pack** only once the card payment has gone through. If the customer opens **Prefer to pay by bank transfer?** instead, you get **New order SJ-..., paying by bank transfer** (don't pack until the money is in) and they are emailed the invoice with the bank details. An order nobody pays for stays **Awaiting payment** on the admin page and no email is sent.
- **Customers pay on the website.** Before ordering, the form shows how they will pay (the card and wallet logos, "secure and encrypted"). Straight after ordering, a payment panel shows the amount due, a **Pay R... now** button, the cards and wallets accepted, and that the payment is secured by Paystack. The logos shown are Visa, Mastercard, Apple Pay, Google Pay and instant EFT, matching what is switched on in the Paystack dashboard under **Settings > Preferences > Accept payments via** (instant EFT works once Paystack's extra KYC review is done). No unpaid invoice is emailed for them: once Paystack confirms the payment, the customer is emailed the **paid** invoice (PDF), plus the calendar invite for a collection. The bank details still show on the page for anyone who would rather transfer.
- **Locker prices must be fixed** so the total is known when the customer orders. On the admin page, under **Settings**, set **Pudo locker prices** to `14 90, 29 120, 500 150` (under 15 gels R90, 15 to 29 R120, 30 or more R150) and make sure **Pudo shipping** is `no` (otherwise the box-size Pudo prices are used instead).
- **Pay by card link:** invoices that are still emailed unpaid (orders Greg enters himself, door requests he accepts with a fee, or one sent again with **Email invoice**) have a **Pay by card** link, as does the day-before collection reminder. The link opens Paystack for exactly that order. The customer's email sits after `#` in the link, so it never reaches a server, and the link only works with the email the order was placed with.

1. In Paystack, open **Settings > API Keys & Webhooks** and copy the **Test Secret Key** (it starts with `sk_test_`). Never put it in the website files.
2. In Apps Script, click the gear (**Project Settings**). Under **Script properties**, click **Add script property**. Property: `PAYSTACK_SECRET_KEY`. Value: the key. **Save script properties**.
3. Paste the new `Code.gs`, run `setup` once and allow the new permission ("Connect to an external service"). Then deploy a **New version** as in "Changing things later" below.
4. Back in Paystack, on the same page, set **Test Webhook URL** to your web app address (the one ending in `/exec`). This marks the order paid even if the customer closes the page before coming back.
5. Place a collection order and pay with Paystack's test card. The order should turn **Paid**. Then place a Pudo locker order, accept it with a fee on the admin page, and use the **Pay by card** link in the invoice email.
6. To take real money: once Paystack approves the business, swap the property for the **Live Secret Key** (`sk_live_`) and set the **Live Webhook URL** to the same address.

To switch card payments off, delete the `PAYSTACK_SECRET_KEY` property. The page goes back to bank transfer only.

A payment is only counted after the script asks Paystack itself, so a faked message changes nothing. If Paystack received a different amount from the order total (for example the order was edited meanwhile), the order is not marked paid and Greg gets an email. Card orders have "Paid by card (Paystack ...)" added to their notes. Paystack keeps about 3% of each card payment.

## Moving it to Greg's accounts

Nothing is tied to your accounts except where the pieces live, so moving is a few steps:

1. Share the sheet with Greg. He opens it and chooses **File > Make a copy**. The script comes with the copy, and so do the orders. (Or repeat Part 1 from scratch and paste the old rows into **Orders**.)
2. In the copy open **Extensions > Apps Script**, run `setup` (this creates a new admin key) and deploy as a web app again (Part 1, step 6). Alert emails will then come from his account.
3. Put the new web app address into `docs/config.js`.
4. Move the site: transfer the GitHub repository to Greg, or have him create his own and push the folder (Part 2).
5. Use the new admin link. The old key and link stop working when you switch the address.

## How it works

- **Order page and Greg's page** are plain static files. No build step, no framework.
- **The backend** is one Apps Script file bound to the sheet. The pages send it JSON with `fetch`. The body is sent as plain text so the browser does not need a CORS preflight request, which Apps Script cannot answer.
- **The sheet is the database.** The **Orders** tab has one row per order. Greg can read it, filter it or export it any time.
- **Money is worked out on the server**, in whole cents. The page shows a total, and if the price changed in the meantime the server refuses the order and the customer sees the new total first.
- **Invoice numbers** are sequential (SJ-0001, SJ-0002, ...). They are handed out under a lock, so two orders at the same moment never get the same number.
- **Double taps and retries** do not create duplicate orders. Each order carries a request id, and the same id returns the order that already exists.
- **Admin actions** need the admin key. Customers never see it, and the bank details are only returned to someone who has just placed an order, or to Greg.
- **Customer text** is never trusted: it is shown as plain text, length-limited, and stored so Sheets cannot read it as a formula.
- **Spam:** the order page has a hidden field that bots fill in, and accepts at most 12 orders an hour. Orders Greg enters himself are not limited.
- **Invoice emails** are made on the server: the invoice is written as a page and Apps Script turns it into a PDF. They come from the Google account that deployed the script, show the brand name as the sender, and replies go to the **Email me new orders** address. A failed email never fails the order; it shows as an invoice that was not emailed, and **Email invoice** tries again.
- **The order page photo** is kept in a hidden **Photo** tab of the sheet, as text split over a few cells (one cell holds at most 50,000 characters). That way no Google Drive permission is needed. Leave that tab alone; change the photo from the admin page. Each phone downloads a photo once and keeps it until it is replaced.
- **Email limits:** a free Google account can send to about 100 addresses a day. Each order from the order page uses two (Greg's alert and the customer's invoice), and marking it paid uses one more. That is plenty for a small shop. A Google Workspace account allows 1,500.

### Not included, on purpose

One product only (in a choice of flavours). No stock counts. Courier bookings are made by hand in The Courier Guy portal. No automatic bank matching. No refunds or partial payments. No email reminders for unpaid orders. Fake orders from the order page are possible; they sit under **Awaiting payment** and can be cancelled. Someone could type a stranger's email into the order page, who would then get one invoice email; the hourly cap limits this.

### Privacy

The sheet holds customers' names, contacts, email addresses and delivery addresses. Do not share the sheet. Share only the admin link, and only with the person who runs the orders.

## Troubleshooting

| What you see | Why | Fix |
| --- | --- | --- |
| Order page: "This page is not connected yet" | `docs/config.js` still has the placeholder | Paste the web app address into `config.js` and push |
| Order page: "We could not load the order form" | Wrong address, or "Who has access" is not Anyone | Open the address in a browser tab. You should see `{"ok":true,...}`. The address must end in `/exec` |
| Order page: "Ordering opens soon" | Price or bank details are missing | Fill them in under **Settings** |
| Greg's page: "That admin key is not right" | Wrong key, or it was rotated | Run `showAdminKey` in the script editor and use that key |
| Greg's page: "Orders did not load" | No connection, or the service is down | Tap **Try again**. Check the web app address opens in a browser |
| A code change has no effect | The live web app still runs the old version | **Deploy > Manage deployments > pencil > New version** |
| Times are wrong | The script time zone | Use `apps-script/appsscript.json` (Part 1, step 4) |
| No alert emails | Email blank or mistyped, or in spam | Check **Settings > Email me new orders**. Mail comes from the Google account that deployed the script |
| A customer got no invoice email | Spam folder, a mistyped address, or the daily email limit | Ask them to check spam. Check the **Email** column. Then **More > Email invoice**. If it says it could not be sent, try again tomorrow |
| Orders have no **Email** column | `setup` was not run after updating `Code.gs` | Run `setup` once. It adds the columns and keeps everything else |
| Copy invoice does nothing | The in-app browser blocks copying | The invoice text is shown on the screen. Press and hold to select it |

## Trying it on your computer

The tests run the real `Code.gs` against pretend Google services, and the real pages in a real browser.

You need Node 20 or newer.

```
npm install
npx playwright install chromium
npm test
```

`npm run test:server` runs only the backend tests and needs nothing installed.

`npm run dev` starts a local copy of both pages with sample orders and prints the links to open. Nothing is saved, and nothing talks to Google.
