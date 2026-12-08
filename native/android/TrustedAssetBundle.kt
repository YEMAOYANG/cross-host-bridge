package dev.crosshost.bridge

import android.net.Uri

/** A packaged, authenticated local asset directory. Remote origins are never accepted. */
class TrustedAssetBundle(val assetDirectory: String, val entryFile: String = "index.html") {
    companion object {
        const val ORIGIN = "https://appassets.androidplatform.net"
        private val SEGMENT = Regex("^[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$")
    }

    init {
        require(assetDirectory.isNotEmpty() && assetDirectory.split('/').all {
            SEGMENT.matches(it) && it != "." && it != ".."
        }) { "Invalid local asset directory" }
        require(SEGMENT.matches(entryFile) && entryFile.endsWith(".html")) { "Invalid entry file" }
    }

    private val resourcePrefix = "/assets/$assetDirectory/"
    private val entryPath = "$resourcePrefix$entryFile"
    val entryUrl: String = "$ORIGIN$entryPath"

    private fun trustedOrigin(uri: Uri): Boolean = uri.scheme == "https" &&
        uri.host == "appassets.androidplatform.net" && uri.port == -1 && uri.userInfo == null

    internal fun isTrustedDocument(value: String?): Boolean {
        if (value == null) return false
        val uri = Uri.parse(value)
        return trustedOrigin(uri) && uri.encodedPath == entryPath && uri.query == null
    }

    internal fun isTrustedResource(uri: Uri): Boolean {
        val path = uri.path ?: return false
        return trustedOrigin(uri) && uri.query == null && path.startsWith(resourcePrefix) &&
            path.split('/').none { it == "." || it == ".." } &&
            !path.contains('\\') && !path.contains('\u0000') && !path.contains('%')
    }
}
