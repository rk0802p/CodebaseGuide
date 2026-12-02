import { submitCheckoutOrder } from '../src/orders/checkout.js';

export function testCheckoutFlow(): boolean {
  const invoice = submitCheckoutOrder({
    userId: 'u1',
    orderId: 'ord_100',
    subtotalCents: 1000,
    stateCode: 'CA',
  });
  return invoice.totalCents === 1083;
}
