import { auth } from "@/lib/auth";
import { resolveBillingWorkspaceId, workspaceIdFromSearchParams } from "@/lib/billing-workspace";
import { hasActiveManagedSubscription } from "@/lib/managed-offer";
import { isRealStripeCustomerId } from "@/lib/billing";
import { db } from "@/lib/db";
import { redirect } from "next/navigation";
import Link from "next/link";
import { stripe } from "@/lib/stripe";
import { CancelSubscriptionButton } from "@/components/abonnement/cancel-subscription-button";
import { PlanSwitcher } from "@/components/abonnement/plan-switcher";
import { AutoUpgradeToggle } from "@/components/abonnement/auto-upgrade-toggle";
import { Badge } from "@/components/ui/badge";
import { buildDashboardTitleMetadata } from "@/lib/dashboard-metadata";
import { formatNumber, getIntlLocale } from "@/lib/locale-formatting";
import { getPageLocale, type LocaleSearchParams } from "@/lib/request-locale";
import { withLocalePrefix } from "@/lib/site-locale";
import { uiText } from "@/lib/static-copy";
import {
  BILLING_PLANS,
  getEffectiveWordsLimit,
  getStripePriceIdFromEnv,
  resolveBillingPlanKey,
} from "@/lib/billing-plans";

export function generateMetadata() {
  return buildDashboardTitleMetadata("Plan overview", "Plan-Übersicht");
}

const STATUS_BADGE: Record<
  string,
  { de: string; en: string; variant: "default" | "outline" | "destructive" }
> = {
  ACTIVE: { de: "Aktiv", en: "Active", variant: "default" },
  TRIALING: { de: "Testphase", en: "Trial", variant: "default" },
  PAST_DUE: { de: "Zahlung überfällig", en: "Past due", variant: "destructive" },
  CANCELED: { de: "Gekündigt", en: "Canceled", variant: "outline" },
  INACTIVE: { de: "Inaktiv", en: "Inactive", variant: "outline" },
};

type PlanUebersichtPageProps = {
  searchParams: Promise<Awaited<LocaleSearchParams>>;
};

export default async function PlanUebersichtPage({
  searchParams,
}: PlanUebersichtPageProps) {
  const locale = await getPageLocale(searchParams);
  const session = await auth();
  if (!session?.user?.id) redirect(withLocalePrefix("/login", locale));

  const workspaceId = await resolveBillingWorkspaceId(session.user.id, await workspaceIdFromSearchParams(searchParams), true);
  if (!workspaceId) return <p>{uiText(locale, "Choose a workspace in the sidebar.", "Wähle links einen Workspace.")}</p>;
  const membership = await db.organizationMember.findUnique({
    where: { userId_organizationId: { userId: session.user.id, organizationId: workspaceId } },
    include: {
      organization: {
        include: {
          subscription: true,
          workspaceOffer: { select: { id: true, redeemedAt: true, redeemedSubscriptionId: true } },
        },
      },
    },
  });

  const org = membership?.organization;
  const sub = org?.subscription;
  const planKey = resolveBillingPlanKey(org?.plan);
  const plan = BILLING_PLANS[planKey];
  const effectiveWordsLimit = getEffectiveWordsLimit(sub);
  const status = sub?.status ?? "INACTIVE";
  const statusBadge = STATUS_BADGE[status] ?? STATUS_BADGE.INACTIVE;

  const hasStripeCustomer = isRealStripeCustomerId(sub?.stripeCustomerId);
  const individual = sub?.initialWordsRemaining != null;
  const billingInterval = individual || sub?.stripePriceId === getStripePriceIdFromEnv(planKey, "yearly") ? "yearly" : "monthly";

  // Next invoice date from Stripe (best effort — never blocks the page).
  let nextInvoiceDate: string | null = null;
  if (sub?.stripeSubscriptionId) {
    try {
      const stripeSub = await stripe.subscriptions.retrieve(
        sub.stripeSubscriptionId
      );
      const periodEnd = stripeSub.items.data[0]?.current_period_end;
      if (periodEnd) {
        nextInvoiceDate = new Date(periodEnd * 1000).toLocaleDateString(
          getIntlLocale(locale),
          { year: "numeric", month: "2-digit", day: "2-digit" }
        );
      }
    } catch {
      // Stripe not configured or subscription not found.
    }
  }

  return (
    <div className="space-y-5">
      <h1 className="text-2xl font-bold text-gray-900">
        {uiText(locale, "Plan overview", "Plan-Übersicht")}
      </h1>

      <div className="bg-white border border-gray-200 rounded-xl p-8">
        <div className="flex items-start justify-between gap-4">
          <div>
            <p className="text-sm text-gray-600 mb-1">
              {uiText(locale, "Your current plan is:", "Dein aktueller Plan ist:")}
            </p>
            <h2 className="text-lg font-bold text-brand-600">{plan.name}</h2>
          </div>
          <Badge variant={statusBadge.variant} className="shrink-0">
            {locale === "de" ? statusBadge.de : statusBadge.en}
          </Badge>
        </div>

        {hasActiveManagedSubscription(sub, org?.workspaceOffer) && (
          <p className="text-sm text-gray-600 mt-3">
            {uiText(
              locale,
              "We manage your website in our account. That’s why it doesn’t appear in your project list. You can manage your subscription and invoices here.",
              "Wir betreuen deine Website in unserem Konto. Deshalb erscheint sie nicht in deiner Projektliste. Hier verwaltest du dein Abo und deine Rechnungen."
            )}
          </p>
        )}

        {nextInvoiceDate && (
          <p className="text-sm text-gray-600 mt-3">
            {uiText(
              locale,
              `Your next invoice is on ${nextInvoiceDate}`,
              `Deine nächste Rechnung ist am ${nextInvoiceDate}`
            )}
          </p>
        )}

        <ul className="space-y-1.5 mt-5">
          <li className="text-sm text-gray-700">
            {plan.languagesLimit}{" "}
            {uiText(locale, "translated languages", "übersetzte Sprachen")}
          </li>
          <li className="text-sm text-gray-700">
            {plan.projectsLimit} {uiText(locale, "projects", "Projekte")}
          </li>
          <li className="text-sm text-gray-700">
            {formatNumber(plan.wordsLimit, locale)}{" "}
            {uiText(
              locale,
              "translated words / month (standard plan allowance)",
              "übersetzte Wörter / Monat (Standardkontingent des Plans)"
            )}
          </li>
          {effectiveWordsLimit !== plan.wordsLimit && (
            <li className="text-sm text-gray-700">
              {formatNumber(effectiveWordsLimit, locale)}{" "}
              {uiText(
                locale,
                "translated words / month (applicable limit)",
                "übersetzte Wörter / Monat (geltendes Limit)"
              )}
            </li>
          )}
        </ul>

        <p className="text-sm text-gray-600 mt-5">
          {uiText(locale, "Review your", "Überprüfe deine")}{" "}
          <Link
            href={`${withLocalePrefix("/subscription/usage", locale)}?workspaceId=${encodeURIComponent(workspaceId)}`}
            className="text-brand-600 hover:underline"
          >
            {uiText(
              locale,
              "plan usage across all projects.",
              "Plan-Nutzung für alle Projekte."
            )}
          </Link>
        </p>

        <div className="flex items-center justify-between pt-5 mt-5 border-t border-gray-100">
          <CancelSubscriptionButton
            workspaceId={workspaceId}
            subscriptionId={sub?.stripeSubscriptionId ?? null}
            plan={planKey}
          />
        </div>
      </div>

      <PlanSwitcher individual={individual} currentPlan={planKey} hasStripeCustomer={hasStripeCustomer} workspaceId={workspaceId} />
      {!individual && org && membership?.role === "OWNER" && <AutoUpgradeToggle organizationId={org.id} currentPlan={planKey} initialInterval={billingInterval} locale={locale} />}
    </div>
  );
}
