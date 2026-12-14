# WhatsApp message templates

WhatsApp only lets a business send free text to a customer who messaged it in
the last 24 hours. For everyone else Meta needs a **pre-approved template**.
BlitzMall sends the full emoji receipt when it is allowed to, and the template
below otherwise (see `lib/whatsapp.js`).

Create both templates in **Meta Business Manager → WhatsApp Manager → Message
templates**, category **Utility**, language **English** (`en`). Copy the body
exactly: the `{{n}}` placeholders are filled in by the server, in this order.
Once Meta approves them, put each template's name in the server setting shown.

## 1. Order receipt

- Server setting: `WHATSAPP_TEMPLATE_RECEIPT` (for example `order_receipt`)
- Body:

```
🧾 Hi {{1}}, thank you for your BlitzMall order {{2}}!

🛒 {{3}}
💰 Total: {{4}}

📦 We'll message you when it's on the way. 💚
```

| Placeholder | Filled with | Sample for Meta's review |
|---|---|---|
| `{{1}}` | Customer's first name | Jane |
| `{{2}}` | Order number | #A1B2C3 |
| `{{3}}` | Items, one line | Sugar 1kg ×2, Milk 500ml ×1 |
| `{{4}}` | Order total | KES 410 |

## 2. Order status

- Server setting: `WHATSAPP_TEMPLATE_STATUS` (for example `order_status`)
- Body:

```
Hi {{1}}! Your BlitzMall order {{2}} {{3}}. ✅

Thank you for shopping with us 💚
```

| Placeholder | Filled with | Sample for Meta's review |
|---|---|---|
| `{{1}}` | Customer's first name | Jane |
| `{{2}}` | Order number | #A1B2C3 |
| `{{3}}` | "is on the way" or "has been delivered" | is on the way |

## Optional settings

- `WHATSAPP_TEMPLATE_LANG`: the template language code, if not `en`.
- `WHATSAPP_GRAPH_VERSION`: the Meta Graph API version (default `v23.0`).
  Meta retires each version about two years after release.

## Checking it works

HQ → Notify (owner) → **WhatsApp updates → Show recent messages** lists every message
with its delivery state from Meta (sent, delivered, read, failed) and the
reason when one fails. Error `131047` means the customer was outside the
24-hour window and no template was set.
