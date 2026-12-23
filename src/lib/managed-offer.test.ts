import { randomUUID } from "node:crypto";
import test from "node:test";
import assert from "node:assert/strict";
import { hasActiveManagedSubscription, managedOfferId } from "./managed-offer";

test("the managed website note requires this active, redeemed managed subscription", () => {
  const sub = { status: "ACTIVE" as const, stripeSubscriptionId: randomUUID(), initialWordsRemaining: 0 };
  const offer = {
    id: managedOfferId({ id: randomUUID(), organizationId: randomUUID(), userId: randomUUID() }),
    redeemedAt: new Date(),
    redeemedSubscriptionId: sub.stripeSubscriptionId,
  };
  assert.equal(hasActiveManagedSubscription(sub, offer), true);
  assert.equal(hasActiveManagedSubscription(sub, null), false);
  assert.equal(hasActiveManagedSubscription(null, offer), false);
  assert.equal(hasActiveManagedSubscription(sub, { ...offer, id: randomUUID() }), false);
  assert.equal(hasActiveManagedSubscription(sub, { ...offer, redeemedAt: null }), false);
  assert.equal(hasActiveManagedSubscription(sub, { ...offer, redeemedSubscriptionId: randomUUID() }), false);
  assert.equal(hasActiveManagedSubscription({ ...sub, stripeSubscriptionId: null },
    { ...offer, redeemedSubscriptionId: null }), false);
  assert.equal(hasActiveManagedSubscription({ ...sub, initialWordsRemaining: null }, offer), false);
  for (const status of ["CANCELED", "PAST_DUE", "INACTIVE", "TRIALING"] as const) {
    assert.equal(hasActiveManagedSubscription({ ...sub, status }, offer), false);
  }
});
