# Shop API

A modular TypeScript e-commerce backend handling user authentication, session tokens, checkout orders, sales tax, invoicing, rate limiting, and Stripe webhook verification.

## Architecture
- `src/auth/` handles password hashing, login, and JWT-like session tokens.
- `src/billing/` calculates regional sales tax and issues paid invoices.
- `src/orders/` orchestrates checkout submission and order cancellation.
- `src/webhooks/` validates Stripe webhook signatures and dispatches payment events.
