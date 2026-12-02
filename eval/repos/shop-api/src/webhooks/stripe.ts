import crypto from 'node:crypto';
import { type InvoiceRecord, markInvoicePaid } from '../billing/invoice.js';

export function verifyStripeSignature(
  payload: string,
  signatureHeader: string,
  secret: string,
): boolean {
  const digest = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  return digest === signatureHeader;
}

export function handleStripeWebhook(
  payload: string,
  signatureHeader: string,
  secret: string,
  invoice: InvoiceRecord,
): InvoiceRecord {
  if (!verifyStripeSignature(payload, signatureHeader, secret)) {
    throw new Error('Invalid Stripe webhook signature');
  }
  return markInvoicePaid(invoice);
}
