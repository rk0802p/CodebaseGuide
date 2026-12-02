export interface ShopConfig {
  port: number;
  sessionSecret: string;
  stripeWebhookSecret: string;
  defaultTaxRate: number;
}

export function loadShopConfig(env: Record<string, string | undefined>): ShopConfig {
  return {
    port: Number(env.PORT ?? '3000'),
    sessionSecret: env.SESSION_SECRET ?? 'dev-session-secret',
    stripeWebhookSecret: env.STRIPE_WEBHOOK_SECRET ?? 'whsec_dev',
    defaultTaxRate: Number(env.DEFAULT_TAX_RATE ?? '0.08'),
  };
}
