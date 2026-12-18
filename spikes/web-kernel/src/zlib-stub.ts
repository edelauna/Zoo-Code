// just-bash's browser bundle still imports node:zlib for gzip commands; those commands fail in the browser.
const unavailable = () => {
	throw new Error("gzip is not available in the browser executor")
}
export const gunzipSync = unavailable
export const gzipSync = unavailable
export const constants = {}
