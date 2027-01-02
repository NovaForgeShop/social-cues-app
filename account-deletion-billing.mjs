// Account deletion must settle Stripe billing before any connection revoke or
// workspace wipe. Bindings and checkout rows use ON DELETE RESTRICT, so they
// also have to be archived and released before the workspace row can go away.

export const CANCELLABLE_SUBSCRIPTION_STATUSES = Object.freeze([
  "incomplete",
  "trialing",
  "active",
  "past_due",
  "paused",
  "unpaid"
]);

export const OPEN_CHECKOUT_STATUSES = Object.freeze(["reserved", "created"]);

const CANCELLABLE_STATUS_SET = new Set(CANCELLABLE_SUBSCRIPTION_STATUSES);
const OPEN_CHECKOUT_STATUS_SET = new Set(OPEN_CHECKOUT_STATUSES);
const TERMINAL_PROVIDER_STATUSES = new Set(["canceled", "incomplete_expired"]);

export class AccountDeletionError extends Error {
  constructor(message, { status = 409, code = "account_deletion_blocked" } = {}) {
    super(message);
    this.name = "AccountDeletionError";
    this.status = status;
    this.code = code;
  }
}

export function isMissingSupabaseRelation(error) {
  return /Could not find the table|Could not find the function|schema cache|PGRST20[0-9]|PGRST202|404/i.test(String(error?.message || error || ""));
}

function text(value) {
  return String(value || "").trim();
}

function billingCheckFailed(cause) {
  return new AccountDeletionError(
    "Account deletion stopped because workspace billing could not be checked.",
    { status: 503, code: "billing_check_failed", cause }
  );
}

function billingCancelFailed(cause) {
  return new AccountDeletionError(
    "Account deletion stopped because the Stripe subscription could not be canceled.",
    { status: 409, code: "billing_cancel_failed", cause }
  );
}

function billingCheckoutFailed(cause) {
  return new AccountDeletionError(
    "Account deletion stopped because an open Stripe checkout session could not be closed.",
    { status: 409, code: "billing_checkout_close_failed", cause }
  );
}

function billingReleaseFailed(cause) {
  return new AccountDeletionError(
    "Account deletion stopped because billing records could not be released.",
    { status: 409, code: "billing_release_failed", cause }
  );
}

function billingNotConfigured() {
  return new AccountDeletionError(
    "Account deletion stopped because Stripe billing is not configured for an active subscription or checkout session.",
    { status: 409, code: "billing_not_configured" }
  );
}

async function readRecords(reader, workspaceId) {
  if (typeof reader !== "function") throw billingCheckFailed();
  try {
    const rows = await reader(workspaceId);
    if (rows == null) return null;
    if (!Array.isArray(rows)) throw billingCheckFailed();
    return rows;
  } catch (error) {
    if (error instanceof AccountDeletionError) throw error;
    if (isMissingSupabaseRelation(error)) return null;
    throw billingCheckFailed(error);
  }
}

function environmentMatches(configuredEnvironment, recordEnvironment) {
  return Boolean(configuredEnvironment) && configuredEnvironment === text(recordEnvironment);
}

export async function prepareWorkspaceBillingForAccountDeletion({
  workspaceId,
  configuredEnvironment = "",
  listBindings,
  listCheckoutSessions,
  retrieveSubscription,
  cancelSubscription,
  expireCheckoutSession,
  releaseBillingRecords
} = {}) {
  const id = text(workspaceId);
  if (!id) {
    throw new AccountDeletionError("Account deletion stopped because the workspace billing identity is missing.", {
      status: 409,
      code: "billing_workspace_missing"
    });
  }

  const bindings = await readRecords(listBindings, id);
  const checkouts = await readRecords(listCheckoutSessions, id);
  if (bindings == null && checkouts == null) {
    return { skipped: true, reason: "billing_tables_absent", released: false, canceledSubscriptions: 0, expiredCheckouts: 0 };
  }

  const bindingRows = bindings || [];
  const checkoutRows = checkouts || [];
  let canceledSubscriptions = 0;
  let expiredCheckouts = 0;

  for (const binding of bindingRows) {
    const subscriptionId = text(binding?.stripe_subscription_id || binding?.stripeSubscriptionId);
    const status = text(binding?.subscription_status || binding?.subscriptionStatus).toLowerCase();
    if (!subscriptionId || !CANCELLABLE_STATUS_SET.has(status)) continue;
    if (!environmentMatches(configuredEnvironment, binding?.stripe_environment || binding?.stripeEnvironment)) {
      throw billingNotConfigured();
    }
    if (typeof retrieveSubscription !== "function" || typeof cancelSubscription !== "function") {
      throw billingNotConfigured();
    }
    try {
      const current = await retrieveSubscription({
        subscriptionId,
        environment: configuredEnvironment
      });
      const providerStatus = text(current?.status).toLowerCase();
      if (!TERMINAL_PROVIDER_STATUSES.has(providerStatus)) {
        const canceled = await cancelSubscription({
          subscriptionId,
          environment: configuredEnvironment,
          idempotencyKey: `account-deletion:${id}:${subscriptionId}`
        });
        const canceledStatus = text(canceled?.status).toLowerCase();
        if (canceledStatus && !TERMINAL_PROVIDER_STATUSES.has(canceledStatus) && canceledStatus !== "canceled") {
          throw billingCancelFailed();
        }
      }
      canceledSubscriptions += 1;
    } catch (error) {
      if (error instanceof AccountDeletionError) throw error;
      throw billingCancelFailed(error);
    }
  }

  for (const checkout of checkoutRows) {
    const sessionId = text(checkout?.stripe_session_id || checkout?.stripeSessionId);
    const status = text(checkout?.lifecycle_status || checkout?.lifecycleStatus).toLowerCase();
    if (!sessionId || !OPEN_CHECKOUT_STATUS_SET.has(status)) continue;
    if (!environmentMatches(configuredEnvironment, checkout?.stripe_environment || checkout?.stripeEnvironment)) {
      throw billingNotConfigured();
    }
    if (typeof expireCheckoutSession !== "function") throw billingNotConfigured();
    try {
      await expireCheckoutSession({
        checkoutSessionId: sessionId,
        environment: configuredEnvironment,
        idempotencyKey: `account-deletion-checkout:${id}:${sessionId}`
      });
      expiredCheckouts += 1;
    } catch (error) {
      if (error instanceof AccountDeletionError) throw error;
      throw billingCheckoutFailed(error);
    }
  }

  if (!bindingRows.length && !checkoutRows.length) {
    return { skipped: false, reason: "no_billing_records", released: false, canceledSubscriptions, expiredCheckouts };
  }
  if (typeof releaseBillingRecords !== "function") throw billingReleaseFailed();
  try {
    await releaseBillingRecords(id);
  } catch (error) {
    if (error instanceof AccountDeletionError) throw error;
    throw billingReleaseFailed(error);
  }
  return { skipped: false, reason: "released", released: true, canceledSubscriptions, expiredCheckouts };
}
