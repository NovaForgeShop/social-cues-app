import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  AccountDeletionError,
  prepareWorkspaceBillingForAccountDeletion
} from "./account-deletion-billing.mjs";

const workspaceId = "11111111-1111-4111-8111-111111111111";
let checks = 0;

function equal(actual, expected, message) {
  checks += 1;
  assert.equal(actual, expected, message);
}

function check(value, message) {
  checks += 1;
  assert.ok(value, message);
}

async function rejectsDeletion(action, code) {
  checks += 1;
  await assert.rejects(action, error => error instanceof AccountDeletionError && error.code === code);
}

function activeBinding(overrides = {}) {
  return {
    workspace_id: workspaceId,
    stripe_environment: "test",
    stripe_customer_id: "cus_synthetic000001",
    stripe_subscription_id: "sub_synthetic000001",
    subscription_status: "active",
    ...overrides
  };
}

function openCheckout(overrides = {}) {
  return {
    workspace_id: workspaceId,
    stripe_environment: "test",
    stripe_session_id: "cs_test_synthetic000001",
    lifecycle_status: "created",
    ...overrides
  };
}

await rejectsDeletion(() => prepareWorkspaceBillingForAccountDeletion({
  workspaceId,
  configuredEnvironment: "test",
  listBindings: async () => {
    throw new Error("database unavailable");
  },
  listCheckoutSessions: async () => []
}), "billing_check_failed");

const skipped = await prepareWorkspaceBillingForAccountDeletion({
  workspaceId,
  listBindings: async () => null,
  listCheckoutSessions: async () => null
});
equal(skipped.skipped, true);
equal(skipped.reason, "billing_tables_absent");

const empty = await prepareWorkspaceBillingForAccountDeletion({
  workspaceId,
  configuredEnvironment: "test",
  listBindings: async () => [],
  listCheckoutSessions: async () => [],
  releaseBillingRecords: async () => {
    throw new Error("release should not run without billing rows");
  }
});
equal(empty.released, false);
equal(empty.reason, "no_billing_records");

const cancelCalls = [];
const released = [];
const success = await prepareWorkspaceBillingForAccountDeletion({
  workspaceId,
  configuredEnvironment: "test",
  listBindings: async () => [activeBinding()],
  listCheckoutSessions: async () => [openCheckout()],
  retrieveSubscription: async () => ({ status: "active" }),
  cancelSubscription: async input => {
    cancelCalls.push(input);
    return { status: "canceled" };
  },
  expireCheckoutSession: async input => {
    cancelCalls.push(input);
    return { status: "expired" };
  },
  releaseBillingRecords: async id => {
    released.push(id);
  }
});
equal(success.released, true);
equal(success.canceledSubscriptions, 1);
equal(success.expiredCheckouts, 1);
equal(released[0], workspaceId);
equal(cancelCalls[0].subscriptionId, "sub_synthetic000001");
equal(cancelCalls[1].checkoutSessionId, "cs_test_synthetic000001");

await rejectsDeletion(() => prepareWorkspaceBillingForAccountDeletion({
  workspaceId,
  configuredEnvironment: "test",
  listBindings: async () => [activeBinding()],
  listCheckoutSessions: async () => [],
  retrieveSubscription: async () => ({ status: "active" }),
  cancelSubscription: async () => {
    throw new Error("stripe cancel failed");
  },
  releaseBillingRecords: async () => {
    throw new Error("release must not run after cancel failure");
  }
}), "billing_cancel_failed");

await rejectsDeletion(() => prepareWorkspaceBillingForAccountDeletion({
  workspaceId,
  configuredEnvironment: "",
  listBindings: async () => [activeBinding()],
  listCheckoutSessions: async () => [],
  releaseBillingRecords: async () => {
    throw new Error("release must not run when billing is unconfigured");
  }
}), "billing_not_configured");

await rejectsDeletion(() => prepareWorkspaceBillingForAccountDeletion({
  workspaceId,
  configuredEnvironment: "test",
  listBindings: async () => [activeBinding({ subscription_status: "canceled", stripe_subscription_id: null })],
  listCheckoutSessions: async () => [openCheckout({ stripe_session_id: null, lifecycle_status: "completed" })],
  releaseBillingRecords: async () => {
    throw new Error("release failed");
  }
}), "billing_release_failed");

const alreadyCanceled = await prepareWorkspaceBillingForAccountDeletion({
  workspaceId,
  configuredEnvironment: "test",
  listBindings: async () => [activeBinding()],
  listCheckoutSessions: async () => [],
  retrieveSubscription: async () => ({ status: "canceled" }),
  cancelSubscription: async () => {
    throw new Error("already canceled subscriptions must not be canceled again");
  },
  releaseBillingRecords: async () => {}
});
equal(alreadyCanceled.canceledSubscriptions, 1);
equal(alreadyCanceled.released, true);

const serverSource = await readFile(new URL("./server.mjs", import.meta.url), "utf8");
const deletionStart = serverSource.indexOf("async function deleteSignedInAccount");
const deletionEnd = serverSource.indexOf("function youtubeTokenRevocationConfirmed", deletionStart);
const deletionSource = serverSource.slice(deletionStart, deletionEnd);
check(deletionStart >= 0 && deletionEnd > deletionStart, "account deletion function missing");
check(
  deletionSource.indexOf("prepareOwnedWorkspaceBillingForDeletion") < deletionSource.indexOf("revokeYouTubeAccountTokens"),
  "billing must be settled before YouTube token revocation"
);
check(
  deletionSource.indexOf("prepareOwnedWorkspaceBillingForDeletion") < deletionSource.indexOf("purgeWorkspacePlatformData"),
  "billing must be settled before workspace platform purge"
);
check(
  deletionSource.indexOf("/heygen_media_jobs?") < deletionSource.indexOf("/media_assets?"),
  "HeyGen jobs must be deleted before media assets"
);
check(
  deletionSource.includes("/rpc/social_cues_release_workspace_stripe_billing")
    || serverSource.includes("/rpc/social_cues_release_workspace_stripe_billing"),
  "workspace billing release RPC missing from deletion path"
);

const sql = await readFile(new URL("./SUPABASE-STRIPE-ACCOUNT-DELETION.sql", import.meta.url), "utf8");
check(/create table if not exists public\.stripe_billing_deletion_archives/u.test(sql), "archive table missing");
check(/social_cues_release_workspace_stripe_billing/u.test(sql), "release RPC missing");
check(/on delete restrict/iu.test(await readFile(new URL("./SUPABASE-STRIPE-BILLING-LIFECYCLE.sql", import.meta.url), "utf8")), "billing restrict invariant missing");
check(!/grant delete on table public\.stripe_checkout_sessions/iu.test(sql), "checkout table must stay non-deletable by grant");
check(/grant execute on function public\.social_cues_release_workspace_stripe_billing\(uuid\)\s+to service_role/u.test(sql), "release RPC service grant missing");
check(/security definer/u.test(sql), "release RPC must be security definer");

console.log(JSON.stringify({
  ok: true,
  suite: "account-deletion-billing",
  checks
}));
