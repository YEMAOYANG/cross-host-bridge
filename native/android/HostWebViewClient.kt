package dev.crosshost.bridge

import android.content.Context
import android.graphics.Bitmap
import android.net.Uri
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewAssetLoader
import java.io.ByteArrayInputStream

/** Restricts both top-level navigation and resources. Do not replace this client after install. */
internal class HostWebViewClient(
    context: Context,
    private val bridge: HostBridge,
    private val configuration: TrustedAssetBundle
) : WebViewClient() {
    private val assets = WebViewAssetLoader.Builder()
        .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(context.applicationContext))
        .build()

    companion object {
        private fun denied() = WebResourceResponse(
            "text/plain", "UTF-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0))
        )
    }

    override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
        bridge.documentStarted(url)
    }

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
        !request.isForMainFrame || !configuration.isTrustedDocument(request.url.toString())

    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun shouldOverrideUrlLoading(view: WebView, url: String): Boolean = !configuration.isTrustedDocument(url)

    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
        if (request.method != "GET" || (request.isForMainFrame && !configuration.isTrustedDocument(request.url.toString()))) {
            return denied()
        }
        return intercept(request.url)
    }

    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun shouldInterceptRequest(view: WebView, url: String): WebResourceResponse = intercept(Uri.parse(url))

    private fun intercept(uri: Uri): WebResourceResponse =
        (if (configuration.isTrustedResource(uri)) assets.shouldInterceptRequest(uri) else null) ?: denied()

    override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
        if (request.isForMainFrame) bridge.invalidateDocument()
    }

    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun onReceivedError(view: WebView, errorCode: Int, description: String?, failingUrl: String?) {
        bridge.invalidateDocument()
    }
}
