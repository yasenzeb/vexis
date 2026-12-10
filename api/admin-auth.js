// This file used to hold its own copy of the handler, which drifted from the version in
// api/ with the leading underscore. Vercel serves whichever file matches the route, so the
// implementation now lives in exactly one place and this file only re-exports it.
export { default } from './_admin-auth.js';
