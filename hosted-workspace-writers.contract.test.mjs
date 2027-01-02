import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";

const SOURCE_URL = new URL("./server.mjs", import.meta.url);
const GITIGNORE_URL = new URL("./.gitignore", import.meta.url);
const ARTIFACT_URL = new URL("./.tmp/hosted-workspace-writer-inventory.json.log", import.meta.url);
const ARTIFACT_PATH = ".tmp/hosted-workspace-writer-inventory.json.log";
const TARGET_IDENTIFIERS = new Set([
  "localSaveModel",
  "saveModel",
  "saveModelForUser",
  "mirrorWorkspaceModel"
]);
const DIRECT_PATHS = Object.freeze({
  app_state: "app_state.path",
  workspace_models: "workspace_models.path"
});
const CONTEXT_TOKEN_RADIUS = 32;

const CATEGORY_PROFILES = Object.freeze({
  DEF: Object.freeze({
    category: "definition/helper",
    hostedEffect: "definition-only",
    identityProvenance: "not-applicable",
    plannedPhase: "R4.1"
  }),
  LOCAL: Object.freeze({
    category: "local-only revisioned path",
    hostedEffect: "local-file-write-or-bootstrap",
    identityProvenance: "local-runtime",
    plannedPhase: "R4.4"
  }),
  HOSTED_FALLBACK: Object.freeze({
    category: "hosted-capable local filesystem fallback path",
    hostedEffect: "ephemeral-local-file-write-after-hosted-routing",
    identityProvenance: "generic-runtime-with-hosted-reachability",
    plannedPhase: "R4.4"
  }),
  REGISTRY_READ: Object.freeze({
    category: "shared app_state legacy registry/content path",
    hostedEffect: "shared-registry-read",
    identityProvenance: "service-role-read-context",
    plannedPhase: "R4.7"
  }),
  REGISTRY: Object.freeze({
    category: "shared app_state legacy registry/content path",
    hostedEffect: "shared-registry-or-legacy-content-write",
    identityProvenance: "server-registry-or-legacy-context",
    plannedPhase: "R4.7"
  }),
  SNAPSHOT: Object.freeze({
    category: "unconditional workspace snapshot mirror/read path",
    hostedEffect: "workspace-snapshot-read-or-unconditional-write",
    identityProvenance: "service-role-and-user-object",
    plannedPhase: "R4.4/R4.6"
  }),
  CLIENT: Object.freeze({
    category: "authenticated client model/save/recovery path",
    hostedEffect: "workspace-client-snapshot-write",
    identityProvenance: "authenticated-session",
    plannedPhase: "R4.5"
  }),
  AUTH: Object.freeze({
    category: "signup/bootstrap/session/device/auth path",
    hostedEffect: "identity-registry-and-possible-snapshot-write",
    identityProvenance: "authenticated-session-or-bootstrap",
    plannedPhase: "R4.6"
  }),
  PROVIDER: Object.freeze({
    category: "provider callback/webhook/account refresh or repair path",
    hostedEffect: "provider-state-and-possible-snapshot-write",
    identityProvenance: "provider-ingress-or-authenticated-session",
    plannedPhase: "R4.6"
  }),
  CONTENT: Object.freeze({
    category: "content/media/manual evidence path",
    hostedEffect: "workspace-content-snapshot-write",
    identityProvenance: "authenticated-session",
    plannedPhase: "R4.6"
  }),
  WORKER: Object.freeze({
    category: "background queue/worker/lease/result path",
    hostedEffect: "worker-or-queue-result-snapshot-write",
    identityProvenance: "durable-service-job-or-authenticated-session",
    plannedPhase: "R4.6"
  }),
  BILLING: Object.freeze({
    category: "billing/private normalized path",
    hostedEffect: "separate-domain-write",
    identityProvenance: "billing-service-context",
    plannedPhase: "retain-domain-boundary"
  }),
  DELETE: Object.freeze({
    category: "deletion/disconnect/retention path",
    hostedEffect: "workspace-or-registry-delete-state-write",
    identityProvenance: "authenticated-session-or-signed-provider-request",
    plannedPhase: "R4.6/R4.7"
  }),
  READ: Object.freeze({
    category: "read/status/diagnostic-only path",
    hostedEffect: "read-only-table-access",
    identityProvenance: "service-role-read-context",
    plannedPhase: "R4.4"
  })
});
const CLOSED_CATEGORIES = new Set(Object.values(CATEGORY_PROFILES).map(profile => profile.category));
const REQUIRED_CATEGORIES = Object.freeze([
  "definition/helper",
  "local-only revisioned path",
  "shared app_state legacy registry/content path",
  "unconditional workspace snapshot mirror/read path",
  "authenticated client model/save/recovery path",
  "signup/bootstrap/session/device/auth path",
  "provider callback/webhook/account refresh or repair path",
  "content/media/manual evidence path",
  "background queue/worker/lease/result path",
  "billing/private normalized path",
  "deletion/disconnect/retention path",
  "read/status/diagnostic-only path"
]);
const ALLOWED_PRIMITIVES = new Set([...TARGET_IDENTIFIERS, ...Object.values(DIRECT_PATHS)]);

const REVIEWED_ROWS = String.raw`
HW-001|localSaveModel|call|184cabddeab0d332241db846|LOCAL
HW-002|localSaveModel|definition|fb52b0663eeae3a3f14a6308|DEF
HW-003|app_state.path|path|6a77e3ab4f2b7380901a0be4|REGISTRY_READ
HW-004|app_state.path|path|b3eaf79b28a84e81c5f771f5|REGISTRY
HW-005|saveModelForUser|call|23b5a0722fe3d845e4cb7160|PROVIDER
HW-006|saveModelForUser|call|39e7d8744de1519e0f1c1101|PROVIDER
HW-007|saveModelForUser|call|3f17d6ec6ce70880076102d5|PROVIDER
HW-008|mirrorWorkspaceModel|definition|587b317dd8993549502667ae|DEF
HW-009|workspace_models.path|path|61b9e38296b5d0822d41a9fd|SNAPSHOT
HW-010|workspace_models.path|path|00f19f2a675635be19b1cc13|READ
HW-011|workspace_models.path|path|52cf27df651b674c4bf13699|SNAPSHOT
HW-012|mirrorWorkspaceModel|call|891f46221a52469f48c09fe2|SNAPSHOT
HW-013|saveModel|call|237f006cf38ed01f2723b732|REGISTRY
HW-014|saveModel|definition|a0bf4303f27c43895b61c47d|DEF
HW-015|localSaveModel|call|a3651a74f5b0f663315e7c5b|LOCAL
HW-016|localSaveModel|call|f392a9f4940815816c98302e|HOSTED_FALLBACK
HW-017|localSaveModel|call|12038f804ed7b3c07429f668|HOSTED_FALLBACK
HW-018|saveModelForUser|definition|e5d754d1f3ffeceee70e814c|DEF
HW-019|mirrorWorkspaceModel|call|c06d7f8d030114f35fc32aba|DELETE
HW-020|saveModel|call|ef67850bade7db5ece084d3f|DELETE
HW-021|saveModel|call|ef38c7f4d95b3526717382e2|DELETE
HW-022|mirrorWorkspaceModel|call|99521884e306275fa283f1d6|DELETE
HW-023|workspace_models.path|path|828cad51d261923719ad9f06|READ
HW-024|saveModelForUser|call|d93c37bac0a0528258f11fa6|WORKER
HW-025|saveModelForUser|call|78821fdacd2e525e2c8af09a|PROVIDER
HW-026|saveModelForUser|call|330c35bbd91ef81639943926|PROVIDER
HW-027|saveModelForUser|call|a08d920daaea2a43a3d34bb9|PROVIDER
HW-028|saveModelForUser|call|eb3de037fd8b1a48a53c70b4|WORKER
HW-029|saveModelForUser|call|40c5c770cc0898f9fda7ef92|WORKER
HW-030|saveModelForUser|call|52db925c194146e82bace518|WORKER
HW-031|saveModelForUser|call|0674564ea8faf45e6ddd8269|PROVIDER
HW-032|saveModel|call|0294569dc8126f1367b731d1|PROVIDER
HW-033|saveModelForUser|call|c3e3d1a9bab14f8c2c00be9f|PROVIDER
HW-034|saveModel|call|0048e2136661960bcf41b252|PROVIDER
HW-035|workspace_models.path|path|c7a6a9fe372415b241bc4723|SNAPSHOT
HW-036|saveModelForUser|call|a0f8fd9544381f1e951bd707|DELETE
HW-037|saveModel|call|4a0e90289263f469058a3e74|DELETE
HW-038|saveModelForUser|call|d08fd8b5c002094232ff3616|DELETE
HW-039|saveModelForUser|call|5e768741942aced80a78c78d|DELETE
HW-040|saveModelForUser|call|8833206b8419fc311a1e7888|PROVIDER
HW-041|saveModel|call|6e8e93bb1465731951bc5198|REGISTRY
HW-042|saveModel|call|42947565b0138dad12d755e5|REGISTRY
HW-043|saveModelForUser|call|0aa8ceee091d1f251cf15031|PROVIDER
HW-044|saveModel|call|f424db0513b262c1b1a6004a|REGISTRY
HW-045|saveModel|call|86fdd7a12091e20a0a07ba4b|REGISTRY
HW-046|saveModelForUser|call|25f85f5296f9a39009c60240|PROVIDER
HW-047|workspace_models.path|path|fdc268980cc07bac3d82d21b|READ
HW-048|saveModelForUser|call|bac277bba48718a55455400c|PROVIDER
HW-049|saveModelForUser|call|8986842e4d91194d06d7bc82|PROVIDER
HW-050|app_state.path|path|6089cda867a6b9fd28e8f56f|REGISTRY_READ
HW-051|app_state.path|path|df95aa6d473b33670f347f54|REGISTRY
HW-052|app_state.path|path|d7bab89a12a65a9ca9a0b2d8|REGISTRY
HW-053|saveModelForUser|call|50a711a5e6a4ebc66c766727|PROVIDER
HW-054|saveModelForUser|call|6fc22946a84859bbfbc73795|PROVIDER
HW-055|saveModel|call|af54bcacd296682376b81a3d|PROVIDER
HW-056|saveModelForUser|call|474a10a578dd750d6acec2d7|PROVIDER
HW-057|saveModelForUser|call|2044993f9b957460419c345b|PROVIDER
HW-058|saveModelForUser|call|3b94f02580479e2b7c2a310e|PROVIDER
HW-059|saveModelForUser|call|f899ee41ba135cbbe5a0a593|PROVIDER
HW-060|saveModelForUser|call|a73490e2d8209f5fa315670a|PROVIDER
HW-061|saveModelForUser|call|ee1584d4b805b44330c2bb10|PROVIDER
HW-062|saveModelForUser|call|84c39bdad635cf45de719681|PROVIDER
HW-063|saveModelForUser|call|0faf82a66ea3ca39a24cb6ac|PROVIDER
HW-064|saveModelForUser|call|e32e6723bb8490980fab6e14|PROVIDER
HW-065|saveModelForUser|call|0a160d154e43808963bae246|PROVIDER
HW-066|saveModelForUser|call|7b8c2abedafe29c5fc0d0f01|PROVIDER
HW-067|saveModelForUser|call|2a9b23b5b286214a197d65d7|PROVIDER
HW-068|saveModelForUser|call|531316bb37ae8974e39e5986|PROVIDER
HW-069|saveModelForUser|call|a1c71ba80c079b13aee15db5|PROVIDER
HW-070|saveModelForUser|call|6a6dcf9b0347a485321a49bc|PROVIDER
HW-071|saveModelForUser|call|25fc6ec07741a704b61527d0|PROVIDER
HW-072|saveModelForUser|call|b17e79b4da3a1f9a003df1b1|PROVIDER
HW-073|saveModelForUser|call|2acd08c7247b2226187f7ce6|PROVIDER
HW-074|saveModelForUser|call|fb753363e819bbe3ff4e9996|PROVIDER
HW-075|saveModelForUser|call|a7ded36e2c90c103105c67fe|PROVIDER
HW-076|saveModelForUser|call|735a2ffec44199dcdcbed830|PROVIDER
HW-077|saveModelForUser|call|e70688485c52750ee3ae9f27|PROVIDER
HW-078|saveModelForUser|call|3dd34bff0302fda778de34b4|PROVIDER
HW-079|saveModelForUser|call|ff15391c547f0fe1331b6281|PROVIDER
HW-080|saveModelForUser|call|8f506fcbfe78d519dd129639|PROVIDER
HW-081|saveModel|call|78535cfe548bb291c5458e85|PROVIDER
HW-082|saveModelForUser|call|cf83d4a102c0b05fa376ed84|PROVIDER
HW-083|saveModel|call|420b712c820ef1e6fdd3d381|PROVIDER
HW-084|saveModelForUser|call|8d7e6214cfeb2005f5e15257|PROVIDER
HW-085|saveModelForUser|call|414e2376085415e3bbe91c3a|PROVIDER
HW-086|saveModelForUser|call|6f5ddb9afd774bc8d66f9be0|PROVIDER
HW-087|saveModel|call|731b347fa3673eb4aa59482f|PROVIDER
HW-088|saveModel|call|725deb4a3e3e93d8e477c50d|REGISTRY
HW-089|saveModelForUser|call|4a75c92e6b19acf4e50bf31c|PROVIDER
HW-090|saveModelForUser|call|58f974db66433603d082a562|PROVIDER
HW-091|saveModelForUser|call|38b7d86b42d59c9d36772790|PROVIDER
HW-092|mirrorWorkspaceModel|call|67d9d34d86581785e70b5237|SNAPSHOT
HW-093|saveModel|call|c06c77b73fc8fe1bbfe6bb85|REGISTRY
HW-094|saveModelForUser|call|dbc25e0107d7b9754bc915ba|PROVIDER
HW-095|saveModel|call|b92a0b7da34339031208a70e|REGISTRY
HW-096|saveModel|call|422e579e6946d37042db9f90|REGISTRY
HW-097|saveModel|call|368f8ffaacbd75972222de83|REGISTRY
HW-098|saveModelForUser|call|05eecdb927d043d039c8a4d6|PROVIDER
HW-099|saveModelForUser|call|6e493cbc31092ab108b016f8|PROVIDER
HW-100|saveModelForUser|call|f34acde9e107e6d2b89433c2|PROVIDER
HW-101|saveModelForUser|call|e595d75d232d5056a5b206a4|PROVIDER
HW-102|saveModelForUser|call|03a1a3c55251a47830783eae|PROVIDER
HW-103|saveModel|call|055076bda50688b3bb88a16a|PROVIDER
HW-104|saveModel|call|3b5738485cfdebc7198e97db|REGISTRY
HW-105|saveModel|call|0aba8a64c8ea3bef90404ce6|AUTH
HW-106|saveModelForUser|call|ee802ce3933bb8f996425dff|PROVIDER
HW-107|saveModelForUser|call|f3d798752c0a2bee66f51111|PROVIDER
HW-108|saveModel|call|34b0729041ef98c98e6c581c|REGISTRY
HW-109|saveModel|call|a709e00d2aad95746e22515d|REGISTRY
HW-110|saveModelForUser|call|01c1697f82e53988c4a1765e|PROVIDER
HW-111|saveModel|call|5c342b9ee21a7945f0884c14|REGISTRY
HW-112|saveModel|call|d9db5064d87f8b113fbb3d26|REGISTRY
HW-113|saveModelForUser|call|5e08bcb8f13f782cc31aaf05|PROVIDER
HW-114|saveModel|call|714432f6ceb944545115074e|REGISTRY
HW-115|saveModel|call|e7fefed5c60eaaa704fddd8e|REGISTRY
HW-116|saveModelForUser|call|02c62014bbe750224472732b|PROVIDER
HW-117|saveModel|call|10a4c0f739b8aa7e91f84b59|REGISTRY
HW-118|saveModel|call|f5b1e8ab6458c46ba07b71d5|REGISTRY
HW-119|saveModel|call|f0493c3deca2934d2532174b|REGISTRY
HW-120|saveModelForUser|call|af849c55b6b871c218e9c237|PROVIDER
HW-121|saveModelForUser|call|5fdafd2a107c14ec7610310a|PROVIDER
HW-122|saveModel|call|7dc415aeee8253ad0df61fd7|DELETE
HW-123|saveModelForUser|call|7c385a02ccfc25be02aefa24|DELETE
HW-124|saveModel|call|209d29fb4517a815e67caad7|DELETE
HW-125|saveModel|call|b64b0d13b71e185686ba4934|CONTENT
HW-126|saveModel|call|0115c4186ff932ae5b91b655|PROVIDER
HW-127|saveModel|call|834b82099bfcdef1652970a4|REGISTRY
HW-128|saveModel|call|1e332132ec52f1d700952ad7|REGISTRY
HW-129|saveModel|call|4df4d21851451f73d3670166|REGISTRY
HW-130|saveModel|call|b58b20c1a1bc29cdbca93ac9|PROVIDER
HW-131|saveModel|call|e7218fd82de9662af93ef2d8|REGISTRY
HW-132|saveModelForUser|call|d70deadbdbf5da12778ffba8|PROVIDER
HW-133|mirrorWorkspaceModel|call|1f7e531cc9b4e3bf8b5f2459|PROVIDER
HW-134|saveModel|call|b41cc82c197055fb3e9a2fc9|REGISTRY
HW-135|saveModelForUser|call|d2857932ff58b84bb51a020d|PROVIDER
HW-136|saveModel|call|2b9ec49c1bc0806cc26625f7|PROVIDER
HW-137|saveModel|call|465a61c27a9ad4e662736b12|PROVIDER
HW-138|saveModel|call|972ac776ce2161c3df14a429|PROVIDER
HW-139|saveModel|call|bc38bf846454071379e3617f|PROVIDER
HW-140|saveModel|call|eb98a5260caf095e757ee484|PROVIDER
HW-141|saveModel|call|362b5b5e9ae4864a0ee89997|PROVIDER
HW-142|saveModelForUser|call|b6f66be6a6f317a37ccd74e3|PROVIDER
HW-143|saveModel|call|4166192668fb5eee7db40ef0|PROVIDER
HW-144|saveModel|call|cf6fa77be817d091dc66e73f|PROVIDER
HW-145|saveModel|call|f11fd3846c6b6f901b6ae063|PROVIDER
HW-146|saveModel|call|a20ac011307819185a3095fa|PROVIDER
HW-147|saveModel|call|6b12a59c92f2e33d0178e920|PROVIDER
HW-148|saveModel|call|aea65b8e481aae3597410fb4|PROVIDER
HW-149|saveModelForUser|call|e53ac3b4bc352829b7390b99|PROVIDER
HW-150|saveModel|call|d513b33e304850dfeef26c50|PROVIDER
HW-151|saveModel|call|bf2fee095e1170eec393aee5|PROVIDER
HW-152|saveModel|call|f03e7115469a6253588a1d0c|PROVIDER
HW-153|saveModelForUser|call|fbc6fe50fa8492c6fe8b0ad5|PROVIDER
HW-154|saveModel|call|998471dd9d98e51793ebeba5|PROVIDER
HW-155|saveModel|call|d5cfaea18377bc8f2fdf0415|PROVIDER
HW-156|saveModelForUser|call|2f87a8bc9f771fd530b32ef7|PROVIDER
HW-157|saveModel|call|4049ac4d81b373256e0c0f31|PROVIDER
HW-158|saveModelForUser|call|6be88eff09c29487b8334a59|PROVIDER
HW-159|saveModel|call|f6dccf393bea49a4d72eef30|PROVIDER
HW-160|saveModelForUser|call|b10d4f2a88f675109a05aec5|PROVIDER
HW-161|saveModel|call|8c9cc6836eed5e19f7b85646|REGISTRY
HW-162|saveModel|call|090c12193f030fea3978e79e|REGISTRY
HW-163|saveModel|call|2e2f40b0fdef28daa75d8ca1|REGISTRY
HW-164|saveModel|call|fbc646b7715c230709b29068|REGISTRY
HW-165|saveModel|call|ac5d16f46b63200767baee59|REGISTRY
HW-166|saveModelForUser|call|f69e83e61951b91e4ae634b0|PROVIDER
HW-167|mirrorWorkspaceModel|call|0ac751b6931351e39af712b8|PROVIDER
HW-168|saveModel|call|88dd826d57f483c8b6ad5905|REGISTRY
HW-169|saveModelForUser|call|01c76747b9ae1f7b89b6422d|PROVIDER
HW-170|saveModel|call|4a2a02475a4e38124b634d6c|REGISTRY
HW-171|saveModel|call|212501a0d5978e77c602bdae|REGISTRY
HW-172|saveModel|call|90984d7d2d8c02132737f021|REGISTRY
HW-173|saveModel|call|f995d4a50637d45f8972c074|REGISTRY
HW-174|saveModelForUser|call|8e54dfc9d0e53d0ad0916210|PROVIDER
HW-175|saveModel|call|42cc8c54f3d84f63bcb50748|REGISTRY
HW-176|saveModel|call|0ea01cc0100b830bb43fe3b4|REGISTRY
HW-177|saveModel|call|9e45af4ad2ff39a2ac8a0134|REGISTRY
HW-178|saveModel|call|587163d6f7431112df976793|REGISTRY
HW-179|saveModelForUser|call|2ed27485628476f10de53cb4|PROVIDER
HW-180|saveModel|call|ec8447e95e1e4f9b9800a4f8|REGISTRY
HW-181|saveModel|call|8a66daf1483585ccede53075|REGISTRY
HW-182|saveModel|call|92a0c2966ab11002598ce7d5|REGISTRY
HW-183|saveModel|call|97ba7b38f84e136705eef633|REGISTRY
HW-184|saveModelForUser|call|b82b868334dd8bca7f2a0144|PROVIDER
HW-185|mirrorWorkspaceModel|call|24c0ed5e1fde2b9a5ccd0727|PROVIDER
HW-186|saveModel|call|485ca8e575e61ec1edf6ff66|REGISTRY
HW-187|saveModel|call|c08fb491bf65efff9dafd066|REGISTRY
HW-188|saveModel|call|e3004b90afe4e5663329d227|REGISTRY
HW-189|saveModel|call|336e1f6597d04a1da2a7233c|REGISTRY
HW-190|saveModelForUser|call|64f4d978f4721fcc4298d69e|PROVIDER
HW-191|mirrorWorkspaceModel|call|39d76833265c94e0d19388a2|PROVIDER
HW-192|saveModel|call|c8e068ea4cd7f376dfda4254|PROVIDER
HW-193|saveModel|call|0ececf9822b4bf2bdde74ddb|REGISTRY
HW-194|saveModel|call|dd40d5be413b96ca3ce3ab98|REGISTRY
HW-195|saveModel|call|def91bbc3d66d2728cc53524|REGISTRY
HW-196|saveModelForUser|call|ccdc217ce4d0478ac8982b4e|PROVIDER
HW-197|mirrorWorkspaceModel|call|c47dbefd803469f20585700c|PROVIDER
HW-198|saveModel|call|97ca279d9ddef55c48cbe2c1|REGISTRY
HW-199|saveModelForUser|call|b1cce3e3893bc40c1d2a5ebb|PROVIDER
HW-200|saveModel|call|93a522e791236e282beb82a0|REGISTRY
HW-201|saveModel|call|eb8ec84f705ede250da281bd|REGISTRY
HW-202|saveModel|call|7dd14e4d4c0659fea163ecb2|REGISTRY
HW-203|saveModel|call|e570c3ef49636efa9220eb41|REGISTRY
HW-204|saveModelForUser|call|3995cd3a9df38bc53c531af9|PROVIDER
HW-205|saveModel|call|704435ca3567a33f7a518d9a|REGISTRY
HW-206|saveModel|call|43b62e57f1fa84b476bf2e0a|REGISTRY
HW-207|saveModel|call|83e9019513c1d78a25eea9a8|REGISTRY
HW-208|saveModel|call|fdaba10f66615c731c6ca7bc|REGISTRY
HW-209|saveModelForUser|call|ac5177bebf3fc48d54fcf750|PROVIDER
HW-210|saveModel|call|b1f40ff5a5150914466c1ac7|REGISTRY
HW-211|saveModel|call|2bd6c7497a1c162298ffcd1d|REGISTRY
HW-212|saveModel|call|d19acca40faea6eb57df534b|REGISTRY
HW-213|saveModel|call|dbdc1181232819c47a454cf6|REGISTRY
HW-214|saveModelForUser|call|bd57ae003c5d15c9985693cc|PROVIDER
HW-215|mirrorWorkspaceModel|call|ad8e3f64ecfa1011fad3a73d|SNAPSHOT
HW-216|saveModel|call|405bd48a6a2290ce383ff14e|REGISTRY
HW-217|saveModel|call|0ed54dfad31c7b31168fe8b7|REGISTRY
HW-218|saveModel|call|9ba60ef9b0df8a8319386037|REGISTRY
HW-219|saveModel|call|5620323b251f61ff5f7a6227|REGISTRY
HW-220|saveModelForUser|call|1ebd699240742f522a2fb710|PROVIDER
HW-221|mirrorWorkspaceModel|call|2d25565788e40ad3cbf674bd|PROVIDER
HW-222|saveModel|call|4261dddfdafa3cd941f5f889|PROVIDER
HW-223|saveModel|call|d6caf880f3295914af820622|REGISTRY
HW-224|saveModel|call|96bf81988b1a5239c8599ce3|REGISTRY
HW-225|saveModel|call|a8fff9bdce410ec63ffe2f9a|REGISTRY
HW-226|saveModel|call|13662f3add05de2fe1bcac2e|REGISTRY
HW-227|saveModelForUser|call|6ee5996ff3676cb21e7b4576|PROVIDER
HW-228|saveModel|call|524ae22b484048c1b1c44251|REGISTRY
HW-229|saveModel|call|9adc59635927b3bbff64cf72|REGISTRY
HW-230|saveModelForUser|call|f5bcdea22e5c09bac5022945|PROVIDER
HW-231|saveModelForUser|call|36ed8f50291d8d7a3c3f2a74|CONTENT
HW-232|saveModelForUser|call|21c2eb91e0854886ad5108cc|CONTENT
HW-233|saveModelForUser|call|4cc643cc5f68cd2ce243204e|PROVIDER
HW-234|saveModelForUser|call|ff32c9dfdda891994824ab23|CLIENT
HW-235|saveModelForUser|call|b68209666d76b6cc9771daeb|CLIENT
HW-236|saveModel|call|75b6bc10b9681efe0797f8ee|AUTH
HW-237|saveModelForUser|call|f9fd01cdd0c7471d1463b383|AUTH
HW-238|saveModel|call|cd51f6d6452edbf305ffa30b|AUTH
HW-239|saveModel|call|3ad5b22c263ca8056b03c8b1|AUTH
HW-240|saveModelForUser|call|eb0e1ba0e8dc0270b3e1d60b|AUTH
HW-241|saveModel|call|44a919aac657c9ef9f76e570|AUTH
HW-242|saveModelForUser|call|5334cdd9ff6d8eff6380bfa6|PROVIDER
HW-243|saveModel|call|46522495e39757e296328997|REGISTRY
HW-244|saveModelForUser|call|190fc0a3c23b085277552e20|AUTH
HW-245|saveModel|call|6cce21776785099927a62f2b|AUTH
HW-246|saveModel|call|b33e2d6b4854b0ff5cba6aa5|AUTH
HW-247|saveModel|call|442efaaeb29425598fb1e53e|AUTH
HW-248|saveModel|call|5695ff753588baaf0b8da887|AUTH
HW-249|saveModel|call|69ff7ab32f0063d518310f44|AUTH
HW-250|saveModel|call|a6a051b3b4ff9c4f2c3cba0b|AUTH
HW-251|saveModel|call|92200b170f6654b14f4f5232|AUTH
HW-252|saveModelForUser|call|e86bcde2de35f42868f61ee8|CONTENT
HW-253|saveModel|call|120738d9a3b11ff2c9b7140e|AUTH
HW-254|saveModelForUser|call|60e1632b13c8aba705bfce53|CONTENT
HW-255|saveModelForUser|call|f8f8a3962b78469c62375aae|PROVIDER
HW-256|saveModelForUser|call|d716e628e216fed86a2720aa|CONTENT
HW-257|saveModelForUser|call|1ed8af32adb7b02a965e1548|WORKER
HW-258|saveModelForUser|call|c985617c2fd19bd81d42475e|WORKER
HW-259|saveModelForUser|call|0df0e52eec9e3a1d1b7b4b37|WORKER
HW-260|saveModelForUser|call|f9424b58ce6de5803e3f8044|CONTENT
HW-261|saveModelForUser|call|063dd9c936d30faa95e125c0|CONTENT
HW-262|saveModelForUser|call|bdfa06aee5281e9ee3b0a1bc|CONTENT
HW-263|saveModelForUser|call|f92cfaf71bfa3c1e6a8b4f32|WORKER
HW-264|saveModelForUser|call|838212bc269e1344d599eb35|CONTENT
HW-265|saveModelForUser|call|48855833f9d473d605b3f0b4|CONTENT
HW-266|saveModelForUser|call|00b29e83b7dfda90f9f9f114|CONTENT
HW-267|saveModelForUser|call|2579e1a5dd25443d877eb41b|PROVIDER
HW-268|saveModelForUser|call|3ad156c797b5b34e3a5500e2|PROVIDER
HW-269|saveModelForUser|call|e16bfde4ae0cb951ee9d24f0|PROVIDER
HW-270|saveModelForUser|call|7fac5b9e38507397cfd559d9|PROVIDER
HW-271|saveModelForUser|call|239ec6c664d8bdb6240999c4|PROVIDER
HW-272|saveModelForUser|call|26536c84cc99bac466f169b7|CONTENT
HW-273|saveModelForUser|call|8a14bf3cecc7113a34594fd1|PROVIDER
HW-274|saveModelForUser|call|4497e164a367caf0d378b0c9|PROVIDER
HW-275|saveModelForUser|call|7f0e6b34e89e818b58276991|PROVIDER
HW-276|saveModelForUser|call|d96a90e4a01ee87e98fcbffc|PROVIDER
HW-277|saveModelForUser|call|d4aa60f5435dbe7d9fe97423|PROVIDER
HW-278|saveModelForUser|call|edb45f7102b6cb9740aea20c|PROVIDER
HW-279|saveModelForUser|call|2208e63a7eced0253d923860|PROVIDER
HW-280|saveModelForUser|call|cef3b6b8a21a9fcdb378b3cb|PROVIDER
HW-281|saveModelForUser|call|7a7c56fba00d3f70da281615|PROVIDER
HW-282|saveModel|call|42f64119f17a277ea6d819e4|REGISTRY
HW-283|saveModel|call|3f77805aa44bf71563480d5d|REGISTRY
HW-284|saveModel|call|9b3436d9f58e2cb5d52f23bb|REGISTRY
HW-285|saveModel|call|d15a22bf28823958aefe7493|REGISTRY
HW-286|saveModelForUser|call|8b966548f3a6aedf00b5c5f1|PROVIDER
HW-287|saveModelForUser|call|d7c28e61d6fbf3f2938b3d80|PROVIDER
HW-288|saveModelForUser|call|101576209af514fb2583c8f7|PROVIDER
HW-289|saveModelForUser|call|a764d24d86ad160f157f0ea8|PROVIDER
HW-290|saveModelForUser|call|da24f44c2759dda0210b4919|PROVIDER
HW-291|saveModelForUser|call|37e182577b8e100fcf8107ba|PROVIDER
HW-292|saveModelForUser|call|5dc228943cda931a478b36e9|PROVIDER
HW-293|saveModelForUser|call|0fdadb01001035d5b92d427a|CONTENT
HW-294|saveModelForUser|call|dd5a4f331ff7ec04957b6fb0|PROVIDER
HW-295|saveModelForUser|call|a9c88e6f0d5cfe7b9cef449b|PROVIDER
HW-296|saveModelForUser|call|83d4a139e9dbb7bd11f77024|PROVIDER
HW-297|saveModelForUser|call|ddcfdbbdfeb1fee8dfbf1599|PROVIDER
HW-298|saveModelForUser|call|2ce334909d530ab93ee7a202|PROVIDER
HW-299|saveModelForUser|call|429cf8f5ea9aaba02e18e792|CONTENT
HW-300|saveModelForUser|call|01e408b3a4c08b79fcc04c07|PROVIDER
HW-301|saveModelForUser|call|797268c5da8f9904658a8b4c|PROVIDER
HW-302|saveModelForUser|call|1877609138a0ec17cd11de34|PROVIDER
HW-303|saveModelForUser|call|3307fb43eb8947c6d0301c35|PROVIDER
HW-304|saveModelForUser|call|d0a2c0bff9ec47ae575b5868|PROVIDER
HW-305|saveModelForUser|call|8588272d269372ee849c85eb|PROVIDER
HW-306|saveModelForUser|call|9991d00f451907a08f164f77|PROVIDER
HW-307|saveModelForUser|call|b7df1531ea1378bcbbcd1d79|PROVIDER
HW-308|saveModelForUser|call|658ce168d06ed26ddd651f97|PROVIDER
HW-309|saveModelForUser|call|17992b81a60239262f18322d|PROVIDER
HW-310|saveModelForUser|call|6e78745bb6f27f0a5bb49762|PROVIDER
HW-311|saveModelForUser|call|b9ea6465a680b28bbfb5d7ed|PROVIDER
HW-312|saveModelForUser|call|bb12ca4f8ddccad6f7a6133f|PROVIDER
HW-313|saveModel|call|417c5f251137ca93d944c10b|DELETE
HW-314|saveModelForUser|call|2ccff63dcf5810163c2950cd|DELETE
HW-315|saveModel|call|e6dde1b2bed999732f749673|DELETE
HW-316|saveModelForUser|call|43f941222982823092a7e2d6|DELETE
HW-317|saveModelForUser|call|b1af808a277de61733d9d3f2|PROVIDER
HW-318|saveModelForUser|call|604738f5131ce2f2a78ab4f6|PROVIDER
HW-319|saveModelForUser|call|25a1f8f3501d494ae0fb9333|PROVIDER
HW-320|saveModelForUser|call|a26ced626bdeed33b8af080c|PROVIDER
HW-321|saveModelForUser|call|9a3057f60652fa7bc9915abe|PROVIDER
HW-322|saveModel|call|d95ae263142142db349306b2|DELETE
HW-323|saveModelForUser|call|62c72f111bb50e21c5d6efec|DELETE
HW-324|saveModelForUser|call|7c8fa6361491de19a39e1dc1|CONTENT
`;

function sha256(value) {
  return createHash("sha256").update(value).digest("hex");
}

function tokenizeJavaScript(input) {
  const source = input.replace(/\r\n?/g, "\n");
  const tokens = [];
  let index = 0;
  let line = 1;
  let column = 1;

  function advance() {
    const value = source[index++];
    if (value === "\n") {
      line += 1;
      column = 1;
    } else {
      column += 1;
    }
    return value;
  }

  function push(type, value, start, startLine, startColumn) {
    tokens.push({ type, value, start, end: index, line: startLine, column: startColumn });
  }

  function skipLineComment() {
    advance();
    advance();
    while (index < source.length && source[index] !== "\n") advance();
  }

  function skipBlockComment() {
    const startLine = line;
    advance();
    advance();
    while (index < source.length) {
      if (source[index] === "*" && source[index + 1] === "/") {
        advance();
        advance();
        return;
      }
      advance();
    }
    throw new Error(`unterminated block comment starting on line ${startLine}`);
  }

  function scanQuotedString(quote) {
    const start = index;
    const startLine = line;
    const startColumn = column;
    advance();
    let value = "";
    while (index < source.length) {
      const character = advance();
      if (character === "\\") {
        value += character;
        if (index < source.length) value += advance();
        continue;
      }
      if (character === quote) {
        push("string", value, start, startLine, startColumn);
        return;
      }
      value += character;
    }
    throw new Error(`unterminated string starting on line ${startLine}`);
  }

  function regexCanStartAfter(previous) {
    if (!previous) return true;
    if (["return", "throw", "case", "delete", "void", "typeof", "instanceof", "in", "of", "yield", "await", "else", "do"].includes(previous.value)) return true;
    if (["identifier", "number", "string", "regex"].includes(previous.type)) return false;
    return ![")", "]", "}", "++", "--"].includes(previous.value);
  }

  function scanRegex() {
    const start = index;
    const startLine = line;
    const startColumn = column;
    let value = advance();
    let inClass = false;
    while (index < source.length) {
      const character = advance();
      value += character;
      if (character === "\\") {
        if (index < source.length) value += advance();
        continue;
      }
      if (character === "[") inClass = true;
      if (character === "]") inClass = false;
      if (character === "/" && !inClass) {
        while (/[A-Za-z]/.test(source[index] || "")) value += advance();
        push("regex", value, start, startLine, startColumn);
        return;
      }
      if (character === "\n") throw new Error(`unterminated regular expression starting on line ${startLine}`);
    }
    throw new Error(`unterminated regular expression starting on line ${startLine}`);
  }

  function scanTemplate() {
    advance();
    let segmentStart = index;
    let segmentLine = line;
    let segmentColumn = column;
    let value = "";
    while (index < source.length) {
      const character = advance();
      if (character === "\\") {
        value += character;
        if (index < source.length) value += advance();
        continue;
      }
      if (character === "`") {
        if (value) push("string", value, segmentStart, segmentLine, segmentColumn);
        return;
      }
      if (character === "$" && source[index] === "{") {
        if (value) push("string", value, segmentStart, segmentLine, segmentColumn);
        const markerStart = index - 1;
        const markerLine = line;
        const markerColumn = column - 1;
        advance();
        push("punctuator", "${", markerStart, markerLine, markerColumn);
        scanCode(true);
        segmentStart = index;
        segmentLine = line;
        segmentColumn = column;
        value = "";
        continue;
      }
      value += character;
    }
    throw new Error(`unterminated template starting on line ${segmentLine}`);
  }

  function scanCode(stopAtInterpolationEnd = false) {
    let interpolationBraceDepth = 0;
    const punctuators = ["===", "!==", ">>>", "**=", "&&=", "||=", "??=", "...", "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "**", "<<", ">>"];
    while (index < source.length) {
      const character = source[index];
      if (/\s/.test(character)) {
        advance();
        continue;
      }
      if (character === "/" && source[index + 1] === "/") {
        skipLineComment();
        continue;
      }
      if (character === "/" && source[index + 1] === "*") {
        skipBlockComment();
        continue;
      }
      if (stopAtInterpolationEnd && character === "}" && interpolationBraceDepth === 0) {
        const start = index;
        const startLine = line;
        const startColumn = column;
        advance();
        push("punctuator", "}", start, startLine, startColumn);
        return;
      }
      if (character === "'" || character === '"') {
        scanQuotedString(character);
        continue;
      }
      if (character === "`") {
        scanTemplate();
        continue;
      }
      if (character === "/" && regexCanStartAfter(tokens.at(-1))) {
        scanRegex();
        continue;
      }
      const start = index;
      const startLine = line;
      const startColumn = column;
      if (/[A-Za-z_$]/.test(character)) {
        let value = advance();
        while (/[A-Za-z0-9_$]/.test(source[index] || "")) value += advance();
        push("identifier", value, start, startLine, startColumn);
        continue;
      }
      if (/[0-9]/.test(character)) {
        let value = advance();
        while (/[A-Za-z0-9_.]/.test(source[index] || "")) value += advance();
        push("number", value, start, startLine, startColumn);
        continue;
      }
      const punctuator = punctuators.find(candidate => source.startsWith(candidate, index)) || character;
      for (let offset = 0; offset < punctuator.length; offset += 1) advance();
      push("punctuator", punctuator, start, startLine, startColumn);
      if (stopAtInterpolationEnd && punctuator === "{") interpolationBraceDepth += 1;
      if (stopAtInterpolationEnd && punctuator === "}") interpolationBraceDepth -= 1;
    }
    if (stopAtInterpolationEnd) throw new Error("unterminated template interpolation");
  }

  scanCode(false);
  return { source, tokens };
}

function safeTokenFingerprint(token) {
  if (token.type === "string" || token.type === "regex") return `${token.type}:${sha256(token.value)}`;
  if (token.type === "number") return "number:#";
  return `${token.type}:${token.value}`;
}

function structuralDigest(tokens, tokenIndex, primitive, kind, withinToken = 0) {
  const from = Math.max(0, tokenIndex - CONTEXT_TOKEN_RADIUS);
  const to = Math.min(tokens.length, tokenIndex + CONTEXT_TOKEN_RADIUS + 1);
  const context = tokens.slice(from, to).map(safeTokenFingerprint).join("|");
  return sha256(`${primitive}|${kind}|${withinToken}|${context}`);
}

function discoverWriterSites(input) {
  const { tokens } = tokenizeJavaScript(input);
  const sites = [];
  for (const [tokenIndex, token] of tokens.entries()) {
    if (token.type === "identifier" && TARGET_IDENTIFIERS.has(token.value)) {
      const previous = tokens[tokenIndex - 1];
      const beforePrevious = tokens[tokenIndex - 2];
      const next = tokens[tokenIndex + 1];
      const definition = previous?.value === "function" || (previous?.value === "*" && beforePrevious?.value === "function");
      const kind = definition ? "definition" : next?.value === "(" ? "call" : "reference";
      const digest = structuralDigest(tokens, tokenIndex, token.value, kind);
      sites.push({ primitive: token.value, kind, line: token.line, start: token.start, digest, anchor: `sha256:${digest.slice(0, 24)}` });
    }
    if (token.type !== "string") continue;
    for (const [table, primitive] of Object.entries(DIRECT_PATHS)) {
      const expression = new RegExp(`/${table}(?=[/?]|$)`, "g");
      let match;
      let withinToken = 0;
      while ((match = expression.exec(token.value)) !== null) {
        const lineOffset = token.value.slice(0, match.index).split("\n").length - 1;
        const digest = structuralDigest(tokens, tokenIndex, primitive, "path", withinToken);
        sites.push({ primitive, kind: "path", line: token.line + lineOffset, start: token.start + match.index, digest, anchor: `sha256:${digest.slice(0, 24)}` });
        withinToken += 1;
      }
    }
  }
  return sites.sort((left, right) => left.start - right.start || left.primitive.localeCompare(right.primitive));
}

function parseReviewedManifest() {
  const rows = REVIEWED_ROWS.split("\n").map(row => row.trim()).filter(Boolean);
  return rows.map((row, index) => {
    const fields = row.split("|");
    assert.equal(fields.length, 5, `manifest row ${index + 1} must have five fields`);
    const [id, primitive, kind, digestPrefix, profileName] = fields;
    assert.equal(id, `HW-${String(index + 1).padStart(3, "0")}`, `manifest identity ${id} is out of sequence`);
    assert.ok(ALLOWED_PRIMITIVES.has(primitive), `unknown primitive ${primitive}`);
    assert.ok(["call", "definition", "reference", "path"].includes(kind), `unknown site kind ${kind}`);
    assert.equal(Object.values(DIRECT_PATHS).includes(primitive), kind === "path", `path kind mismatch for ${id}`);
    assert.match(digestPrefix, /^[a-f0-9]{24}$/);
    assert.ok(CATEGORY_PROFILES[profileName], `unknown profile ${profileName}`);
    return { id, primitive, kind, digestPrefix, profileName, ...CATEGORY_PROFILES[profileName] };
  });
}

function hasSubsequence(values, expected) {
  for (let index = 0; index <= values.length - expected.length; index += 1) {
    if (expected.every((value, offset) => values[index + offset] === value)) return true;
  }
  return false;
}

function assertReleaseHoldsAndInertAdapter(source) {
  const { tokens } = tokenizeJavaScript(source);
  const values = tokens.map(token => token.value);
  assert.equal(values.filter(value => value === "hostedWorkspacePersistence").length, 0, "server.mjs initializes or references hosted workspace persistence");
  assert.equal(values.filter(value => value === "createHostedWorkspacePersistence").length, 0, "server.mjs creates hosted workspace persistence");
  assert.equal(tokens.filter(token => token.type === "string" && token.value.includes("hosted-workspace-persistence.mjs")).length, 0, "server.mjs imports the inert hosted workspace adapter");

  const gateIndex = values.indexOf("releaseReadinessGates");
  assert.ok(gateIndex >= 0, "release readiness gates are missing");
  const gateValues = values.slice(gateIndex, gateIndex + 48);
  assert.ok(hasSubsequence(gateValues, ["hostedPersistence", ":", "Object", ".", "freeze", "(", "{", "review", ":", "R4", ",", "status", ":", "HOLD", "}", ")"]), "R4 hosted persistence is not held");
  assert.ok(hasSubsequence(gateValues, ["externalUserContent", ":", "HOLD"]), "external user content is not held");
}

function verifyAgainstManifest(source, manifest) {
  assertReleaseHoldsAndInertAdapter(source);
  const sites = discoverWriterSites(source);
  const manifestIds = manifest.map(entry => entry.id);
  assert.equal(new Set(manifestIds).size, manifest.length, "duplicate manifest identity");
  const manifestKeys = manifest.map(entry => `${entry.primitive}|${entry.kind}|${entry.digestPrefix}`);
  assert.equal(new Set(manifestKeys).size, manifest.length, "duplicate manifest structural anchor");
  const discoveredKeys = sites.map(site => `${site.primitive}|${site.kind}|${site.digest.slice(0, 24)}`);
  assert.equal(new Set(discoveredKeys).size, sites.length, "duplicate discovery structural anchor");
  const sourceLineCount = source.split("\n").length;

  const manifestByKey = new Map(manifest.map(entry => [`${entry.primitive}|${entry.kind}|${entry.digestPrefix}`, entry]));
  const matchedIds = new Set();
  const inventory = sites.map(site => {
    assert.ok(Number.isSafeInteger(site.line) && site.line > 0 && site.line <= sourceLineCount, "invalid discovery line");
    assert.match(site.anchor, /^sha256:[a-f0-9]{24}$/);
    const key = `${site.primitive}|${site.kind}|${site.digest.slice(0, 24)}`;
    const entry = manifestByKey.get(key);
    assert.ok(entry, `unreviewed writer site: ${site.primitive} ${site.kind} line ${site.line} ${site.anchor}`);
    assert.ok(!matchedIds.has(entry.id), `manifest entry matched twice: ${entry.id}`);
    matchedIds.add(entry.id);
    assert.ok(CLOSED_CATEGORIES.has(entry.category), `unclassified category for ${entry.id}`);
    return {
      id: entry.id,
      primitive: site.primitive,
      kind: site.kind,
      line: site.line,
      anchor: site.anchor,
      category: entry.category,
      hostedEffect: entry.hostedEffect,
      identityProvenance: entry.identityProvenance,
      plannedPhase: entry.plannedPhase
    };
  });
  const missing = manifest.filter(entry => !matchedIds.has(entry.id));
  assert.deepEqual(missing.map(entry => entry.id), [], `missing reviewed writer sites: ${missing.map(entry => entry.id).join(", ")}`);
  assert.equal(inventory.filter(site => !site.category).length, 0, "unclassified writer sites remain");
  return inventory;
}

function countBy(rows, key) {
  return Object.fromEntries([...new Set(rows.map(row => row[key]))].sort().map(value => [value, rows.filter(row => row[key] === value).length]));
}

function buildArtifact(serverSha256, inventory) {
  const categoryCounts = Object.fromEntries([...CLOSED_CATEGORIES].sort().map(category => [category, inventory.filter(site => site.category === category).length]));
  return {
    schema: "social-cues.hosted-writer-inventory.v1",
    source: "server.mjs",
    serverSha256,
    totalSites: inventory.length,
    primitiveCounts: countBy(inventory, "primitive"),
    categoryCounts,
    unclassified: 0,
    externalRequests: 0,
    mutations: 0,
    r4: "HOLD",
    evidencePath: ARTIFACT_PATH,
    cleanup: {
      childProcesses: 0,
      temporaryServers: 0,
      disposableMutationCopies: "in-memory-only"
    },
    sites: inventory
  };
}

function assertSafeArtifact(artifact) {
  const allowedArtifactKeys = ["categoryCounts", "cleanup", "evidencePath", "externalRequests", "mutations", "primitiveCounts", "r4", "schema", "serverSha256", "sites", "source", "totalSites", "unclassified"].sort();
  const allowedCleanupKeys = ["childProcesses", "disposableMutationCopies", "temporaryServers"].sort();
  const allowedSiteKeys = ["anchor", "category", "hostedEffect", "id", "identityProvenance", "kind", "line", "plannedPhase", "primitive"].sort();
  assert.deepEqual(Object.keys(artifact).sort(), allowedArtifactKeys);
  assert.deepEqual(Object.keys(artifact.cleanup).sort(), allowedCleanupKeys);
  for (const site of artifact.sites) {
    assert.deepEqual(Object.keys(site).sort(), allowedSiteKeys);
    assert.match(site.id, /^HW-[0-9]{3}$/);
    assert.match(site.anchor, /^sha256:[a-f0-9]{24}$/);
    assert.ok(CLOSED_CATEGORIES.has(site.category));
    assert.ok(Object.values(CATEGORY_PROFILES).some(profile => profile.hostedEffect === site.hostedEffect));
    assert.ok(Object.values(CATEGORY_PROFILES).some(profile => profile.identityProvenance === site.identityProvenance));
    assert.ok(Object.values(CATEGORY_PROFILES).some(profile => profile.plannedPhase === site.plannedPhase));
  }
  const serialized = JSON.stringify(artifact);
  assert.doesNotMatch(serialized, /\b(?:await|function|process\.env|authorization|cookie|credential|private[_ -]?key|refresh[_ -]?token|access[_ -]?token|userId|providerId)\b/i);
  assert.doesNotMatch(serialized, /(?:sk_(?:live|test)_[A-Za-z0-9]|whsec_[A-Za-z0-9]|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.|-----BEGIN [A-Z ]+PRIVATE KEY-----)/);
}

const sourceBytes = await readFile(SOURCE_URL);
const source = sourceBytes.toString("utf8").replace(/\r\n?/g, "\n");
const serverSha256 = sha256(sourceBytes);
const manifest = parseReviewedManifest();

test("all hosted writer sites match the exact reviewed manifest", () => {
  assert.ok(manifest.length > 0, "reviewed manifest is empty");
  for (const category of REQUIRED_CATEGORIES) assert.ok(CLOSED_CATEGORIES.has(category), `required category is missing: ${category}`);
  const inventory = verifyAgainstManifest(source, manifest);
  assert.equal(inventory.length, manifest.length);
  assert.deepEqual(inventory.map(site => site.id), manifest.map(entry => entry.id));
});

test("writer discovery rejects real mutations and ignores comment decoys", () => {
  assert.ok(manifest.length > 0, "reviewed manifest is empty");
  const baseline = discoverWriterSites(source).map(site => `${site.primitive}|${site.kind}|${site.digest}`);
  const knownCall = discoverWriterSites(source).find(site => site.kind === "call" && site.primitive === "saveModelForUser");
  assert.ok(knownCall);
  const removed = `${source.slice(0, knownCall.start)}saveModelForUserRemoved${source.slice(knownCall.start + "saveModelForUser".length)}`;
  assert.throws(() => verifyAgainstManifest(`${source}\nvoid saveModel(syntheticModel);\n`, manifest), /unreviewed|missing reviewed/);
  assert.throws(() => verifyAgainstManifest(removed, manifest), /unreviewed|missing reviewed/);
  assert.throws(() => verifyAgainstManifest(`${source}\nvoid saveModelForUser(\n  syntheticModel,\n  syntheticUser\n);\n`, manifest), /unreviewed|missing reviewed/);
  assert.throws(() => verifyAgainstManifest(`${source}\nconst syntheticTablePath = \"/workspace_models?select=workspace_id\";\n`, manifest), /unreviewed|missing reviewed/);
  const commentDecoy = `${source}\n// saveModel(syntheticModel); /workspace_models?select=*\n/* saveModelForUser(syntheticModel); /app_state?id=eq.primary */\n`;
  assert.deepEqual(discoverWriterSites(commentDecoy).map(site => `${site.primitive}|${site.kind}|${site.digest}`), baseline);
  assert.doesNotThrow(() => verifyAgainstManifest(commentDecoy, manifest));
});

test("inventory artifact is deterministic, bounded, ignored, and secret-safe", async () => {
  assert.ok(manifest.length > 0, "reviewed manifest is empty");
  const inventory = verifyAgainstManifest(source, manifest);
  const first = `${JSON.stringify(buildArtifact(serverSha256, inventory), null, 2)}\n`;
  const second = `${JSON.stringify(buildArtifact(serverSha256, inventory), null, 2)}\n`;
  assert.equal(second, first);
  const artifact = JSON.parse(first);
  assertSafeArtifact(artifact);
  const gitignore = (await readFile(GITIGNORE_URL, "utf8")).replace(/\r\n?/g, "\n");
  assert.match(gitignore, /(?:^|\n)\*\.log(?:\n|$)/, "inventory artifact is not covered by the committed log ignore rule");
  assert.ok(ARTIFACT_PATH.endsWith(".log"));
  await mkdir(new URL("./.tmp/", import.meta.url), { recursive: true });
  await writeFile(ARTIFACT_URL, first, "utf8");
  console.log(JSON.stringify({
    contract: artifact.schema,
    totalSites: artifact.totalSites,
    primitiveCounts: artifact.primitiveCounts,
    categoryCounts: artifact.categoryCounts,
    unclassified: artifact.unclassified,
    externalRequests: artifact.externalRequests,
    mutations: artifact.mutations,
    mutationCases: 5,
    r4: artifact.r4,
    evidencePath: artifact.evidencePath,
    cleanup: artifact.cleanup
  }));
});
