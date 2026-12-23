import { createHash, randomUUID } from "node:crypto";
import type { OrganizationMember, Prisma, Subscription, WorkspaceOffer } from "@prisma/client";

type Owner = Pick<OrganizationMember, "id" | "userId" | "organizationId">;
type Offer = Pick<WorkspaceOffer, "id" | "organizationId">;
const prefix = "managed_";

// Keep account data out of links and Stripe metadata. The server compares
// against the stored offer, never against a caller-supplied fingerprint.
// Rotation also changes the nonce for an identical recipient.
function boundId(owner: Owner, nonce: string) {
  const digest = createHash("sha256")
    .update(JSON.stringify([nonce, owner.organizationId, owner.userId, owner.id]))
    .digest("base64url");
  return prefix + nonce + "_" + digest;
}

export function managedOfferId(owner: Owner) {
  return boundId(owner, randomUUID());
}

export function isManagedOffer(id: string) {
  return id.startsWith(prefix);
}

export function hasActiveManagedSubscription(
  sub: Pick<Subscription, "status" | "stripeSubscriptionId" | "initialWordsRemaining"> | null | undefined,
  offer: Pick<WorkspaceOffer, "id" | "redeemedAt" | "redeemedSubscriptionId"> | null | undefined,
) {
  return sub?.status === "ACTIVE" && sub.initialWordsRemaining != null && !!sub.stripeSubscriptionId &&
    !!offer?.redeemedAt && offer.redeemedSubscriptionId === sub.stripeSubscriptionId && isManagedOffer(offer.id);
}

// Only internal preparation and settlement may check the original owner
// without an interactive actor. Removing and recreating membership revokes it.
export async function offerOwnerMatches(
  client: Pick<Prisma.TransactionClient, "organization">,
  offer: Offer,
  actor: string | null,
) {
  if (!isManagedOffer(offer.id)) return true;
  const workspace = await client.organization.findUnique({
    where: { id: offer.organizationId },
    select: {
      plan: true,
      members: { take: 2, select: { id: true, organizationId: true, userId: true, role: true } },
      projects: { take: 1, select: { id: true } },
    },
  });
  if (!workspace || workspace.plan !== "FREE" || workspace.projects.length || workspace.members.length !== 1)
    return false;
  const [owner] = workspace.members;
  const nonce = offer.id.slice(prefix.length).split("_")[0];
  return owner.role === "OWNER" && (actor === null || actor === owner.userId) && boundId(owner, nonce) === offer.id;
}

export class PaidOfferNeedsReview extends Error {
  constructor() {
    super("Paid offer recipient changed");
  }
}
