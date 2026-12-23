import { createHash, randomUUID } from "node:crypto";
import { isManagedOffer, managedOfferId, offerOwnerMatches } from "./managed-offer";
import { db } from "./db";
import { appendWorkspaceAuditEvent } from "./audit-events";
import { isRealStripeCustomerId } from "./billing";
import { offerEnabledFor, type offerTerms } from "./workspace-offer";

export async function reserveOffer(
  terms: ReturnType<typeof offerTerms.parse>,
  livemode: boolean,
  replaceExpiredId?: unknown,
  confirmedOwnerId?: unknown,
) {
  if (!offerEnabledFor({ organizationId: terms.organizationId, livemode })) throw Error("Disabled");
  return db.$transaction(async (tx) => {
    const { organizationId } = terms;
    await tx.$queryRaw`SELECT id FROM "Organization" WHERE id = ${organizationId} FOR UPDATE`;
    const local = await tx.subscription.findUniqueOrThrow({ where: { organizationId } });
    const workspace = await tx.organization.findUniqueOrThrow({
      where: { id: organizationId },
      include: {
        projects: { select: { domain: true } },
        members: { include: { user: { select: { email: true } } } },
      },
    });
    const managed = confirmedOwnerId !== undefined;
    const owner = workspace.members[0];
    if (managed && (workspace.projects.length || workspace.members.length !== 1 ||
        owner.userId !== confirmedOwnerId || owner.role !== "OWNER" ||
        workspace.plan !== "FREE" || local.status !== "ACTIVE" || local.initialWordsRemaining !== null))
      throw Error("Expected the confirmed owner of an empty free workspace");
    if (
      (!managed && !workspace.projects.length) ||
      !workspace.members.some((m) => m.role === "OWNER") ||
      !workspace.projects.every((p) => p.domain.endsWith(".invalid") === !livemode) ||
      !workspace.members.every((m) => !!m.user.email && m.user.email.endsWith(".invalid") === !livemode)
    )
      throw Error();
    if (
      local.plan !== "FREE" ||
      local.stripeSubscriptionId ||
      isRealStripeCustomerId(local.stripeCustomerId) ||
      (await tx.billingCommand.findFirst({ where: { workspaceId: organizationId, action: "CHECKOUT" } }))
    )
      throw Error();
    const existing = await tx.workspaceOffer.findUnique({ where: { organizationId } });
    if (existing && (isManagedOffer(existing.id) !== managed ||
        !(await offerOwnerMatches(tx, existing, owner.userId)))) throw Error("Offer recipient changed");
    const id = managed ? managedOfferId(owner) : randomUUID();
    if (replaceExpiredId !== undefined) {
      if (!existing || existing.id !== replaceExpiredId || existing.livemode !== livemode ||
          existing.redeemedAt || existing.redeemedSubscriptionId || existing.expiresAt > new Date() ||
          (existing.sessionId && !existing.expiredAt)) throw Error("Offer has not safely ended");
      // Keep the link identifiers out of the activity feed.
      const ref = (value: string) => createHash("sha256").update(value).digest("hex");
      await appendWorkspaceAuditEvent(tx, { organizationId, actorUserId: null, category: "billing",
        action: "offer.reissued", metadata: { affectedId: ref(existing.id), targetId: ref(id) } });
      // One slot per workspace. Rotate the identity atomically. No old link,
      // provisioning retry, session or payment can bind to the successor.
      return tx.workspaceOffer.update({ where: { id: existing.id }, data: {
        ...terms, id, createdAt: new Date(), expiredAt: null, syncRevision: 0,
        stripeCustomerId: null, annualPriceId: null, setupPriceId: null, promotionId: null, sessionId: null,
      } });
    }
    if (!existing) return tx.workspaceOffer.create({ data: { ...terms, id, livemode } });
    if (
      existing.livemode !== livemode ||
      existing.redeemedAt ||
      existing.expiredAt ||
      existing.plan !== terms.plan ||
      existing.firstYearCents !== terms.firstYearCents ||
      existing.renewalCents !== terms.renewalCents ||
      existing.extraWords !== terms.extraWords ||
      +existing.expiresAt !== +terms.expiresAt
    )
      throw Error();
    return existing;
  });
}
