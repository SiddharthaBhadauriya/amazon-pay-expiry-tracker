# amazon-pay-expiry-tracker

# Amazon Pay Expiry Tracker

A lightweight Chrome extension that helps you track the estimated expiry of Amazon Pay balance credits on **Amazon.in**.

## 💡 Why I Built This

I wanted to check when my Amazon Pay balance would expire and how much of it was approaching its expiry date. After spending around 15 minutes navigating through Amazon Pay, I couldn't find a straightforward way to see this information.

So, I decided to build a small Chrome extension to solve the problem.

## ✨ Features

- **Track Wallet Credits:** Reads credit and debit transactions from your Amazon Pay balance history.
- **Estimated Expiry Dates:** Estimates expiry dates for individual credits.
- **Upcoming Expiries:** Shows how much balance is expected to expire in the coming days.
- **Balance Calculation:** Tracks the estimated remaining balance using an oldest-credit-first spending approach.
- **Transaction Report:** Allows you to download a detailed report of transactions and estimated expiries.

## 🛠️ Installation

The extension is not currently published on the Chrome Web Store. You can install it manually:

1. Clone this repository or download the ZIP file.
2. Extract the ZIP file, if downloaded.
3. Open Google Chrome and navigate to `chrome://extensions/`.
4. Enable **Developer mode**.
5. Click **Load unpacked**.
6. Select the extracted project folder containing `manifest.json`.

That's it! Open your Amazon.in account and navigate to your Amazon Pay balance history.

## ⚙️ How It Works

The extension reads transaction details from the Amazon Pay balance history page and processes them to estimate:

- Remaining balance from individual credits.
- Estimated expiry dates.
- Credits approaching expiry within the selected period.

## ⚠️ Important Notes

- Expiry dates are estimates, not official expiry information provided by Amazon.
- The extension assumes a default validity of **365 days** unless an explicit expiry date is available.
- Results depend on the transaction history loaded on the Amazon Pay page. Incomplete history may affect the calculations.
- This is an independent personal project and is **not affiliated with, endorsed by, or sponsored by Amazon**.
- Transaction data is processed locally by the extension; it is not intentionally sent to an external server.

## 🤝 Contributions

Suggestions, feedback, and contributions are welcome!

If you find a bug or have an idea for improvement, feel free to open an issue or submit a pull request.

## 📄 License

See the repository's license file for usage and redistribution terms.
