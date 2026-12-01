/**
 * EdgeRouter version metadata.
 *
 * `APP_VERSION` is the human version (bumped by hand with releases).
 * `APP_COMMIT_SHA` is filled from the generated `buildInfo.ts` (see
 * scripts/generate-build-info.mjs) so /health reports the commit that is
 * actually deployed; the committed fallback only applies to checkouts that have
 * not run a build.
 */

import { BUILD_COMMIT_SHA, BUILD_TIME } from "./buildInfo";

export const APP_NAME = "EdgeRouter";
export const APP_VERSION = "2.0.0";
export const APP_COMMIT_SHA = BUILD_COMMIT_SHA || "unknown";
export const APP_BUILD_TIME = BUILD_TIME || "";
