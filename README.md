# SAN Rental Calculator: setup guide

Rental quotation calculator for Solusi Audio Nusantara.

- `index.html`: the app. It goes on GitHub Pages.
- `Code.gs`: the backend. It goes inside the Google Sheet that holds the data.

## How security works

- People sign in with Google. Every request carries their Google sign-in token. The backend checks that token with Google, then checks that the email is **active on the Users tab**. Anyone else is turned away.
- The Google Sheet is **not shared with anyone** except you, the owner. Sales users never open the Sheet. They only see what the backend sends them, and buying prices, lease cost, subcon cost and profit are removed before anything reaches a Sales login.
- The page on GitHub holds no data. The Client ID written in it is not a secret.

---

## 1. Create the database Sheet (5 min)

1. Create a new Google Sheet, for example **SAN Rental DB**, with the Google account that will own the data.
2. Open **Extensions › Apps Script**. Delete the sample code and paste in all of `Code.gs`. Save.

## 2. Create the Google sign-in Client ID (10 min)

1. Go to <https://console.cloud.google.com>. Create a project, for example **SAN Rental**.
2. Open **APIs & Services › OAuth consent screen**. Choose **External**, then fill in the app name, your email and the support email. No extra scopes are needed. Publish the app. Sign-in that only asks for email and name doesn't need Google's review.
3. Open **APIs & Services › Credentials › Create credentials › OAuth client ID**:
   - Application type: **Web application**
   - Authorized JavaScript origins: `https://YOUR-GITHUB-USERNAME.github.io`. Add `http://localhost:8000` too if you want to test on your own computer.
4. Copy the **Client ID** (it ends in `.apps.googleusercontent.com`).

## 3. Finish the backend

1. In Apps Script, paste the Client ID into `const CLIENT_ID = '…'` at the top of `Code.gs`.
2. Pick **setup** in the function menu and press **Run**. Allow the permissions it asks for. This does two things:
   - It creates all the tabs.
   - It loads your data from `Kalkulator_rental.xlsx`: 61 equipment models, categories, crew rates, vendors, rigging and genset, and segments. It also adds **you** as Admin.
3. Go to **Deploy › New deployment › Web app**:
   - Execute as: **Me**
   - Who has access: **Anyone**. This is safe because every call still checks the Google sign-in and the Users tab.
4. Copy the **Web app URL** (it ends in `/exec`).

## 4. Put the app on GitHub Pages

1. In `index.html`, near the top of the script, fill in:
   ```js
   CLIENT_ID: '…apps.googleusercontent.com',
   API_URL: 'https://script.google.com/macros/s/…/exec'
   ```
2. Create a GitHub repo, for example `san-rental`, and upload `index.html`.
3. Open **Settings › Pages**, set Source to **Deploy from a branch**, pick `main` and `/ (root)`, and save.
4. Open `https://YOUR-GITHUB-USERNAME.github.io/san-rental/` and sign in with your Google account.

## 5. First things to do in the app

1. **Users:** add your team. **Admin** sees costs and profit. **Sales** sees client prices only.
2. **Settings:** fill in the company address, phone and email, the quotation terms in both languages, and the **lease %**. 0.8% is a placeholder.
3. **Equipment:** fill in the buying prices for the items marked "Buying price missing" (Yamaha DZR15, DXS18XLF, Roland amps, Marshall, tower lift, stand mic).
4. **Units & serials:** register your units. Pick a model, the number of units and a tag prefix (for example `SAN-LA`), then type in the serial numbers. A model with no units registered shows "stock not tracked" and gets no stock warnings. Once its units are registered, stock is checked against bookings.

## Updating the backend later

After you change `Code.gs`, go to **Deploy › Manage deployments › Edit (pencil) › Version: New version › Deploy**. The URL stays the same, so nothing changes in `index.html`.

---

## Pricing rules used

- **Equipment rate per day:** buying price × rate %, rounded **up** to the rounding step (25,000; 5,000 for SM58 and SLX-4D). A fixed rate overrides this (used for the keyboard and drum set). Rate % is set per model, with the category as the default.
- **Equipment** is charged × **event days**. Crew lines marked "per crew day" are charged × **crew days**. Everything else is charged once per event.
- **Client price** = subtotal ÷ (1 − margin up) × (1 − discount). The margin up goes into each line's rate on the quotation, so the client never sees it.
- **Cost (Admin only)** = crew cost + per-event and vendor cost + subcon equipment rent + equipment lease. Lease = own units × lease per day × event days.
- **Discounts:** Sales can give up to the segment's default discount. Anything higher is saved as "needs approval", and the quotation prints with a DRAFT mark until an Admin saves it.

## Changes from the old spreadsheet

- The transport charge is counted once. In the old sheet it was counted in both per-event and per-day.
- The discount now applies **after** margin up.
- Install and transport cost is subtracted from profit once. The old sheet subtracted it twice.
- Rigging, genset and subcon lines now count as both price and cost.
- **Crew is now charged × crew days.** The old sheet charged it × event days but costed it × crew days.
- Rigging price is seeded as 12,179,487, from your formula 7,000,000 / 97.5% + 5,000,000. Please check it.
- The Mackie Thump12A and Thump15A sizes were swapped in the sheet. They are corrected here.
