// Public legal copy for Social Cues App LLC. Server routes wrap these bodies
// in the marketing shell. Keep disclosures aligned with actual subprocessors
// and platform policies; do not invent vendors or retention windows.

export const legalEntityName = "Social Cues App LLC";
export const legalMailingAddress = "30 Indian Creek TRL, Sharpsburg, GA 30277";
export const legalGoverningLaw = "State of Georgia, United States";
export const legalWebsite = "https://socialcuesapp.com";
export const legalEffectiveDate = "January 2, 2027";

export const googleApiLimitedUseDisclosure =
  "Social Cues App LLC's use and transfer to any other app of information received from Google APIs will adhere to the Google API Services User Data Policy, including the Limited Use requirements.";

export const etsyTrademarkDisclaimer =
  "The term 'Etsy' is a trademark of Etsy, Inc. This application uses the Etsy API but is not endorsed or certified by Etsy, Inc.";

function contactBlock(supportEmail) {
  return `<p>${legalEntityName}<br>${legalMailingAddress}<br>Website: <a href="${legalWebsite}">${legalWebsite}</a><br>Email: <a href="mailto:${supportEmail}">${supportEmail}</a></p>`;
}

export function privacyPolicyBody({ supportEmail, brandHomeUrl, brandDomain }) {
  return `
    <h1>Social Cues Privacy Policy</h1>
    <p><strong>Last updated:</strong> ${legalEffectiveDate}</p>
    <p><strong>Controller:</strong> ${legalEntityName}</p>
    ${contactBlock(supportEmail)}
    <p>This Privacy Policy explains how ${legalEntityName} ("Social Cues," "we," "us") collects, uses, shares, and retains personal information when you use ${brandDomain} and the Social Cues application (the "Service"). It also describes rights available under the GDPR, UK GDPR, and CCPA/CPRA.</p>

    <h2>Who we are and how to contact us</h2>
    <p>${legalEntityName} is the controller of account, billing, and product-usage data for the Service. When you connect a social, store, or creator account, we also process audience comments, messages, mentions, and related metrics as a processor or service provider acting on your instructions to operate the workspace features you request. Privacy questions, access requests, and deletion requests can be sent to <a href="mailto:${supportEmail}">${supportEmail}</a> or by mail to the address above. You can also use in-app disconnect, <a href="/data-deletion">Data deletion</a>, and the authenticated Delete my account control in Settings.</p>

    <h2>Information we collect</h2>
    <ul>
      <li><strong>Account and workspace data:</strong> name, email, password hash or identity-provider identifiers, workspace settings, device/session records, and support messages.</li>
      <li><strong>Connected-account data:</strong> platform identifiers, handles, granted scopes, encrypted OAuth tokens, and connection status for services you choose to link.</li>
      <li><strong>Campaign and media data:</strong> drafts, approvals, schedules, captions, uploaded or generated media, and publish receipts.</li>
      <li><strong>Audience and analytics data:</strong> comments, replies, mentions, direct-message metadata needed for inbox features, webhook payloads, and live metrics from connected platforms.</li>
      <li><strong>Commerce catalog data:</strong> product and shop metadata from stores you connect. Social Cues does not currently request Shopify protected customer order data.</li>
      <li><strong>Billing data:</strong> when paid checkout is enabled, Stripe processes payment details. Social Cues stores customer and subscription identifiers, not full card numbers.</li>
      <li><strong>Technical data:</strong> IP address, browser type, request identifiers, and error diagnostics needed to operate and secure the Service.</li>
    </ul>

    <h2>Cookies and sessions</h2>
    <p>Social Cues uses a strictly necessary HttpOnly session cookie (<code>sc_session</code>) to keep you signed in. The app may also use local storage or session storage for interface state such as the last OAuth return. We do not use third-party advertising cookies. You can clear cookies in your browser; doing so signs you out.</p>

    <h2>How we use information and GDPR lawful bases</h2>
    <p>We use personal information to provide the Service, authenticate users, maintain connected accounts, generate approved content, show audience insights, secure the product, comply with law, and communicate about the account. Where the GDPR or UK GDPR applies, we rely on:</p>
    <ul>
      <li><strong>Contract</strong> — to create and operate your workspace and connected-account features.</li>
      <li><strong>Legitimate interests</strong> — to secure the Service, prevent abuse, debug errors, and improve reliability, balanced against your rights.</li>
      <li><strong>Consent</strong> — for optional AI processing of YouTube comments and metrics, and for any optional marketing you later choose. You may withdraw consent in Settings.</li>
      <li><strong>Legal obligation</strong> — to keep records required by tax, accounting, or platform-compliance rules.</li>
    </ul>

    <h2>Audience comments, messages, and mentions</h2>
    <p>When you connect supported accounts, Social Cues may read comments, replies, mentions, and similar audience conversations so the workspace can show an inbox, a 7-day audience digest, and Signal Score insights. Cached social events are retained for no more than 30 days, except that cached X mentions and replies are retained for no more than 7 days. Disconnecting a platform deletes that platform's stored tokens and cached audience records for the workspace.</p>

    <h2>AI briefs, voice, and likeness</h2>
    <p>Audience intelligence briefs may be generated with OpenAI using a sanitized digest of recent audience language. OpenAI API data is not used to train OpenAI models by default. OpenAI may retain API abuse-monitoring logs for up to 30 days unless a Zero Data Retention arrangement applies. Social Cues does not use YouTube, X, Meta, or other platform data to train generalized AI/ML models.</p>
    <p>YouTube comments and metrics are sent to OpenAI only after you turn on the explicit AI consent toggle in workspace Settings. The toggle is off by default. If you leave it off, Social Cues still computes local deterministic cues without sending YouTube data to OpenAI. X content is not used to train models. Campaign voiceovers may be generated with ElevenLabs from the script you submit. Avatar or video generation may use HeyGen when you connect that service. Provider credentials stay on the server.</p>

    <h2>YouTube API Services and Google user data</h2>
    <p>Social Cues uses YouTube API Services. By connecting a YouTube channel or using YouTube features, you agree to the <a href="https://www.youtube.com/t/terms">YouTube Terms of Service</a>. Google's handling of information is described in the <a href="https://policies.google.com/privacy">Google Privacy Policy</a>.</p>
    <p>Social Cues accesses YouTube channel identity, comments, analytics, playlists, activity, and related Authorized Data only to provide the user-facing features you request, such as inbox review, analytics, and approved publishing. We store encrypted YouTube OAuth tokens and cached YouTube comments/metrics only as needed for those features.</p>
    <p>You can disconnect YouTube in Social Cues. Disconnecting revokes the Google token where possible and deletes stored YouTube tokens, connected-account rows, cached comments, and YouTube metrics. You can also revoke Social Cues' access at any time in Google Security Settings: <a href="https://security.google.com/settings/security/permissions">https://security.google.com/settings/security/permissions</a>. If Google access is revoked outside the app, Social Cues re-checks stored YouTube authorization at least every 30 days and deletes stored YouTube data when access is no longer valid.</p>
    <p>${googleApiLimitedUseDisclosure} See the <a href="https://developers.google.com/terms/api-services-user-data-policy">Google API Services User Data Policy</a>.</p>
    <p>Google Business Profile access, if offered, uses a separate <code>business.manage</code> consent and remains unavailable until Google approves that API access.</p>

    <h2>Connected platforms and subprocessors</h2>
    <p>If you connect Facebook, Instagram, Threads, X, YouTube, TikTok, Bluesky, Mastodon, WooCommerce, Shopify, Etsy, LinkedIn, Pinterest, Patreon, Discord, Twitch, Canva, OpusClip, HeyGen, or other supported services, Social Cues requests only the permissions needed for the features you use. We do not sell Meta, YouTube, X, TikTok, or other platform data.</p>
    <p>We share personal information with service providers that process it on our behalf:</p>
    <ul>
      <li><strong>Supabase</strong> — hosted database, authentication, and file storage.</li>
      <li><strong>Vercel</strong> — application hosting and request logs.</li>
      <li><strong>Stripe</strong> — payment processing when billing is enabled.</li>
      <li><strong>Sentry</strong> — error monitoring with default PII collection disabled and request secrets scrubbed.</li>
      <li><strong>OpenAI</strong> — optional audience-brief generation from sanitized digests.</li>
      <li><strong>ElevenLabs</strong> — server-side voice generation from approved scripts.</li>
      <li><strong>OpusClip</strong> — video clipping when you connect that account.</li>
      <li><strong>HeyGen</strong> — avatar or video generation when you connect that account.</li>
      <li><strong>Canva</strong> — design import or export when you connect that account.</li>
      <li><strong>Connected OAuth platforms you choose to link</strong> — Meta (Facebook, Instagram, Threads), YouTube/Google, TikTok, X, Shopify, Etsy, and the other providers listed above, solely to perform the actions you authorize.</li>
    </ul>
    <p>We may also disclose information if required by law, to protect rights and safety, or as part of a merger or reorganization with notice where required.</p>

    <h2>International transfers</h2>
    <p>Social Cues is operated from the United States. If you access the Service from the EEA, UK, or Switzerland, your information may be transferred to the United States and other countries where our providers operate. Where required, we use appropriate safeguards such as Standard Contractual Clauses and provider data-processing terms.</p>

    <h2>Retention</h2>
    <ul>
      <li>Account, workspace, campaign, and media records: kept while the account is active, then deleted after a verified account-deletion request, subject to short-lived backups and legal holds.</li>
      <li>OAuth tokens and connected-account rows: deleted when you disconnect the platform, complete Meta data deletion, or delete the account.</li>
      <li>Cached social comments, mentions, replies, and webhook payloads: deleted after 30 days. Cached X mentions and replies: deleted after 7 days.</li>
      <li>YouTube Authorized Data: deleted on disconnect, and within 7 days of an in-app disconnect request. Externally revoked YouTube access is detected and purged within 30 days.</li>
      <li>Meta deletion confirmation records: kept as a pseudonymized confirmation code, status, and timestamp so you can check deletion status. Raw Meta user identifiers are not retained in that audit record.</li>
      <li>Security, billing, and worker-run logs: typically up to 30 days, unless a longer period is required for fraud prevention or law.</li>
      <li>OpenAI abuse-monitoring logs: up to 30 days under OpenAI API terms.</li>
    </ul>

    <h2>Your GDPR and UK GDPR rights</h2>
    <p>If you are in the EEA or UK, you may request access, correction, deletion, restriction, portability, and objection, and you may withdraw consent where processing is based on consent. You may lodge a complaint with your local supervisory authority. Contact <a href="mailto:${supportEmail}">${supportEmail}</a> to exercise these rights. We may need to verify your identity before fulfilling a request.</p>

    <h2>CCPA/CPRA Notice at Collection and California rights</h2>
    <p>We collect the categories listed above: identifiers, commercial information, internet activity, professional information you submit, and inferences used for audience insights. We collect them to operate the Service, secure accounts, and provide requested features. We do not sell personal information and do not share it for cross-context behavioral advertising. California residents may request to know, access, correct, or delete personal information, and may limit certain uses of sensitive personal information. We will not discriminate against you for exercising these rights. Submit requests to <a href="mailto:${supportEmail}">${supportEmail}</a> or use Delete my account in Settings.</p>

    <h2>Children</h2>
    <p>Social Cues is not directed to children under 13, or under 16 where a higher age applies. You must be at least 13 years old, and at least 16 in the EEA/UK unless a lower digital-consent age applies in your country and a parent or guardian has authorized use. We do not knowingly collect personal information from children under those ages. Contact us to delete any such information.</p>

    <h2>Security</h2>
    <p>OAuth tokens are stored encrypted on the server. Browser code does not receive provider secrets. No method of transmission or storage is completely secure, but we use access controls, HMAC-verified webhooks, and PII scrubbing appropriate to the Service.</p>

    <h2>Data deletion</h2>
    <p>You can disconnect accounts in Social Cues, delete your account from Settings, or request deletion of Meta-related data. See <a href="/data-deletion">Data deletion</a>. Meta can also send a signed deletion callback. After processing, Social Cues returns a confirmation code and a status page at <a href="/data-deletion-status">/data-deletion-status</a>.</p>

    <h2>Changes</h2>
    <p>We may update this policy as the Service or legal requirements change. The "Last updated" date will change when we do. Material changes will be posted on this page.</p>

    <h2>Contact</h2>
    ${contactBlock(supportEmail)}
    <p>Canonical policy URL: <a href="${brandHomeUrl}/privacy">${brandHomeUrl}/privacy</a></p>
  `;
}

export function termsOfServiceBody({ supportEmail, brandHomeUrl, brandDomain }) {
  return `
    <h1>Social Cues Terms of Service</h1>
    <p><strong>Last updated:</strong> ${legalEffectiveDate}</p>
    <p>These Terms of Service ("Terms") are a contract between you and ${legalEntityName}, ${legalMailingAddress} ("Social Cues," "we," "us"). By creating an account or using ${brandDomain} or the Social Cues application (the "Service"), you agree to these Terms and to the <a href="/privacy">Privacy Policy</a>.</p>
    ${contactBlock(supportEmail)}

    <h2>The Service</h2>
    <p>Social Cues helps users plan, review, schedule, publish, and analyze social media campaigns. Features may include connected-account workflows, audience insights, AI-assisted briefs, voice generation, and media tools. The Service is designed to keep a person in control: generated or queued content should be reviewed and approved by an authorized user before publishing or external use.</p>

    <h2>Eligibility and accounts</h2>
    <p>You must be able to form a binding contract and meet the age rules in the Privacy Policy. You are responsible for account credentials, workspace members you invite, and activity under your account. Provide accurate registration information and keep it current.</p>

    <h2>Connected accounts and platform terms</h2>
    <p>You may connect only accounts, Pages, profiles, shops, channels, or other assets that you own or are authorized to manage. You are responsible for maintaining access, permissions, and compliance with each connected platform's terms.</p>
    <p>Facebook, Instagram, Threads, and related Meta features are used only for the permitted purpose of the granted Meta permissions. Public embeds are for front-end views of public content. Publishing, insights, and messaging workflows require the correct assets, permissions, and user approval.</p>
    <p>By using YouTube features in Social Cues, you agree to be bound by the YouTube Terms of Service at <a href="https://www.youtube.com/t/terms">https://www.youtube.com/t/terms</a>.</p>
    <p>${etsyTrademarkDisclaimer}</p>

    <h2>Acceptable use</h2>
    <p>You may not use Social Cues for spam, fake engagement, deceptive automation, unsupported claims, unauthorized scraping, impersonation, illegal content, malware, or attempts to bypass platform limits, App Review, or rate limits. You may not reverse engineer the Service except where applicable law allows, or interfere with other users or providers.</p>

    <h2>User content and license</h2>
    <p>You retain ownership of campaigns, captions, media, comments you manage, and other content you submit ("User Content"). You grant ${legalEntityName} a limited, worldwide, non-exclusive license to host, process, transmit, display, and create technical copies of User Content solely to operate, secure, and improve the Service for you, including sending content to subprocessors as described in the Privacy Policy. This license ends when the content is deleted from the Service, except for residual backup copies deleted in the ordinary course and records we must keep by law.</p>
    <p>You represent that you have the rights needed to submit User Content and to connect each account, including music, trademarks, privacy, and publicity rights.</p>

    <h2>AI output, voice, and likeness</h2>
    <p>AI-generated briefs, captions, or suggestions may be inaccurate, incomplete, or similar to other outputs. You must review AI output before use. Social Cues does not guarantee that AI output is original, non-infringing, or fit for a particular campaign.</p>
    <p>If you use ElevenLabs voice generation or HeyGen avatar/video features, you warrant that you own or have permission to use the scripts, voices, faces, names, and likenesses you submit, and that the output will not impersonate a real person without authorization or violate publicity, privacy, or platform rules. You may not use the Service for deceptive voice cloning or unauthorized deepfakes.</p>

    <h2>Subscriptions, auto-renewal, cancellation, and refunds</h2>
    <p>Paid plans, when checkout is enabled, are billed in advance on a monthly recurring basis unless a different interval is shown at purchase. <strong>Subscriptions automatically renew</strong> at the then-current price until you cancel. You can cancel before the next renewal from the billing portal or by contacting <a href="mailto:${supportEmail}">${supportEmail}</a>. Cancellation stops future charges and takes effect at the end of the current paid period unless we state otherwise.</p>
    <p>Except where required by law, fees already paid are non-refundable. If we charge you in error, contact us within 30 days and we will correct the charge. Taxes may apply.</p>
    <p>Alpha invite codes may record a promotional <strong>Alpha 20% off forever</strong> discount. That discount applies to eligible recurring Social Cues subscription fees while the discounted subscription remains active and in good standing. It does not unlock the app by itself, does not apply to third-party provider fees, and ends if the subscription is cancelled and not restored under the same promotion. We may change list prices with notice before the next renewal.</p>
    <p>Until checkout is activated, the Service may be offered as invite-only early access without charging a subscription fee.</p>

    <h2>Intellectual property</h2>
    <p>Social Cues, including software, branding, and documentation, is owned by ${legalEntityName} or its licensors. These Terms do not grant you any right to our trademarks except to identify the Service accurately. Feedback you send may be used to improve the Service without obligation to you.</p>

    <h2>Third-party services</h2>
    <p>The Service interoperates with third-party platforms and AI/media providers. Those services are governed by their own terms. Social Cues is not responsible for third-party outages, API changes, App Review decisions, or content those platforms host.</p>

    <h2>Disclaimer of warranties</h2>
    <p>THE SERVICE IS PROVIDED "AS IS" AND "AS AVAILABLE." TO THE MAXIMUM EXTENT PERMITTED BY LAW, ${legalEntityName.toUpperCase()} DISCLAIMS ALL WARRANTIES, WHETHER EXPRESS, IMPLIED, OR STATUTORY, INCLUDING MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE, TITLE, AND NON-INFRINGEMENT. WE DO NOT WARRANT THAT THE SERVICE WILL BE UNINTERRUPTED, ERROR-FREE, OR THAT AUDIENCE, ANALYTICS, OR AI OUTPUT WILL BE ACCURATE.</p>

    <h2>Limitation of liability</h2>
    <p>TO THE MAXIMUM EXTENT PERMITTED BY LAW, ${legalEntityName.toUpperCase()} AND ITS MEMBERS, MANAGERS, AND SUPPLIERS WILL NOT BE LIABLE FOR INDIRECT, INCIDENTAL, SPECIAL, CONSEQUENTIAL, EXEMPLARY, OR PUNITIVE DAMAGES, OR FOR LOST PROFITS, REVENUE, DATA, OR GOODWILL. OUR TOTAL LIABILITY FOR ALL CLAIMS ARISING OUT OF THE SERVICE OR THESE TERMS WILL NOT EXCEED THE GREATER OF (A) THE AMOUNTS YOU PAID TO SOCIAL CUES FOR THE SERVICE IN THE 12 MONTHS BEFORE THE CLAIM OR (B) ONE HUNDRED U.S. DOLLARS (US $100). SOME JURISDICTIONS DO NOT ALLOW CERTAIN LIMITATIONS, SO SOME OF THE ABOVE MAY NOT APPLY TO YOU.</p>

    <h2>Indemnification</h2>
    <p>You will indemnify and hold harmless ${legalEntityName} and its members, managers, and agents from claims, damages, losses, and expenses (including reasonable attorneys' fees) arising out of your User Content, your connected accounts, your campaigns, your breach of these Terms, or your violation of law or third-party rights, including platform terms and publicity rights.</p>

    <h2>Suspension and termination</h2>
    <p>You may stop using the Service and delete your account at any time. We may suspend or terminate access if you breach these Terms, create risk or legal exposure, or if a platform requires us to disable a feature. Upon termination, your license to use the Service ends. Provisions that by their nature should survive, including ownership, disclaimers, liability limits, and indemnification, will survive.</p>

    <h2>Governing law</h2>
    <p>These Terms are governed by the laws of the ${legalGoverningLaw}, without regard to conflict-of-law rules. Courts located in Georgia, United States, have exclusive jurisdiction over disputes, except that either party may seek injunctive relief in any court of competent jurisdiction. If you are a consumer, mandatory consumer-protection laws of your country of residence may also apply.</p>

    <h2>Changes</h2>
    <p>We may update these Terms. The "Last updated" date will change when we do. Continued use after the updated Terms are posted constitutes acceptance, except where additional consent is required by law.</p>

    <h2>Contact</h2>
    ${contactBlock(supportEmail)}
    <p>Canonical terms URL: <a href="${brandHomeUrl}/terms">${brandHomeUrl}/terms</a></p>
  `;
}

export function dataDeletionBody({ supportEmail, status = false, code = "", record = null, escapeHtml }) {
  const safe = typeof escapeHtml === "function" ? escapeHtml : (value => String(value ?? ""));
  const heading = status ? "Data deletion status" : "Delete your Social Cues data";
  let statusBlock = "";
  if (status) {
    if (!code) {
      statusBlock = `
        <p>Enter the confirmation code Meta or Social Cues returned after a deletion request.</p>
        <form method="get" action="/data-deletion-status">
          <label>Confirmation code<br><input name="code" required maxlength="120" style="min-width:min(100%,28rem);padding:10px;margin-top:6px"></label>
          <div style="height:12px"></div>
          <button class="btn primary" type="submit">Check status</button>
        </form>`;
    } else if (!record) {
      statusBlock = `
        <p>No deletion request was found for confirmation code <strong>${safe(code)}</strong>.</p>
        <p>Check the code and try again, or contact <a href="mailto:${supportEmail}">${supportEmail}</a>.</p>`;
    } else {
      const completed = record.completed !== false;
      statusBlock = `
        <div class="notice">
          <p><strong>Status:</strong> ${safe(completed ? "completed" : (record.status || "in progress"))}</p>
          <p><strong>Confirmation code:</strong> ${safe(record.confirmationCode || code)}</p>
          <p><strong>Received:</strong> ${safe(record.receivedAt || "unavailable")}</p>
          ${record.completedAt ? `<p><strong>Completed:</strong> ${safe(record.completedAt)}</p>` : ""}
        </div>
        <p>This page shows the stored deletion status for that confirmation code. Social Cues keeps only a minimal confirmation record after Meta or account deletion is processed.</p>`;
    }
  }
  return `
    <h1>${heading}</h1>
    <p>${legalEntityName} provides these steps to delete a Social Cues account and the social data stored for connected platforms.</p>
    ${status ? statusBlock : `
    <h2>Delete data from inside Social Cues</h2>
    <ol>
      <li>Sign in and open Accounts to disconnect each connected Facebook Page, Instagram account, YouTube channel, X account, TikTok account, Shopify shop, and other social or store account you no longer want Social Cues to use.</li>
      <li>Open Settings and use <strong>Delete my account</strong>. Confirm by typing DELETE. Social Cues revokes stored provider tokens where the platform supports revocation, deletes workspace records, and signs you out.</li>
      <li>You can also email <a href="mailto:${supportEmail}">${supportEmail}</a> from the account email and ask for account deletion.</li>
    </ol>
    <h2>Meta data deletion</h2>
    <p>If you remove Social Cues from Facebook or Instagram, Meta can send a signed deletion request to Social Cues. That callback is processed at <a href="/api/meta/data-deletion">/api/meta/data-deletion</a>. After Meta accepts the request, Social Cues returns a confirmation code and a status URL. Open <a href="/data-deletion-status">/data-deletion-status</a> and enter the confirmation code to see whether deletion completed.</p>
    <h2>What deletion covers</h2>
    <p>Deletion removes stored connection tokens, connected-account rows, cached comments and mentions, audience briefs, webhook copies, workspace media records, and account profile data tied to the request, subject to short-lived security logs required to operate the service. Meta deletion keeps only a pseudonymized confirmation record so the status page can answer a confirmation-code lookup.</p>
    `}
    <p>Questions: <a href="mailto:${supportEmail}">${supportEmail}</a>. Mail: ${legalMailingAddress}.</p>
  `;
}
