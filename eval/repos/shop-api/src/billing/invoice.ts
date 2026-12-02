import { calculateSalesTax } from './tax.js';

export interface InvoiceRecord {
  invoiceId: string;
  orderId: string;
  subtotalCents: number;
  taxCents: number;
  totalCents: number;
  paid: boolean;
}

export function createInvoice(
  invoiceId: string,
  orderId: string,
  subtotalCents: number,
  stateCode: string,
): InvoiceRecord {
  const taxCents = calculateSalesTax(subtotalCents, stateCode);
  return {
    invoiceId,
    orderId,
    subtotalCents,
    taxCents,
    totalCents: subtotalCents + taxCents,
    paid: false,
  };
}

export function markInvoicePaid(invoice: InvoiceRecord): InvoiceRecord {
  return { ...invoice, paid: true };
}
