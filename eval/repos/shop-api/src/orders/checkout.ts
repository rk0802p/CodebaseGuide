import { type InvoiceRecord, createInvoice } from '../billing/invoice.js';
import { checkRateLimit } from '../middleware/rate-limit.js';

export interface CheckoutInput {
  userId: string;
  orderId: string;
  subtotalCents: number;
  stateCode: string;
}

export function submitCheckoutOrder(input: CheckoutInput): InvoiceRecord {
  const allowed = checkRateLimit(`checkout:${input.userId}`, 10);
  if (!allowed) {
    throw new Error('Checkout rate limit exceeded');
  }
  return createInvoice(`inv_${input.orderId}`, input.orderId, input.subtotalCents, input.stateCode);
}

export function cancelOrder(orderId: string): { orderId: string; cancelled: boolean } {
  return { orderId, cancelled: true };
}
