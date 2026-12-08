package com.ddjsq.activity.integration

import android.app.Activity
import android.os.Looper
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import com.ddjsq.activity.bridge.ActivityBridge
import com.ddjsq.activity.bridge.ActivityNavigationService

/**
 * Owns one fresh, dedicated WebView and its bridge. All methods run on the main thread.
 * Add [view] to the host layout, then call [load]. Destroy this owner with the host view.
 * Do not replace the WebViewClient or use this WebView to load other pages.
 */
class ActivityWebViewContainer(
    activity: Activity,
    navigation: ActivityNavigationService,
    appVersion: String
) {
    init {
        requireMainThread()
        check(!activity.isFinishing && !activity.isDestroyed) { "Activity is no longer available" }
    }

    private val webView = WebView(activity)
    private val bridge: ActivityBridge = try {
        ActivityBridge.install(webView, navigation, appVersion)
    } catch (error: Exception) {
        webView.destroy()
        throw error
    }
    private var disposed = false

    /** The owned WebView, exposed as a View so it can be added to any native layout. */
    val view: View get() = webView

    /** Loads the packaged assets/activity/index.html. Call after adding [view] to the layout. */
    fun load() {
        requireMainThread()
        check(!disposed) { "ActivityWebViewContainer has been disposed" }
        bridge.load()
    }

    fun onResume() {
        requireMainThread()
        if (!disposed) webView.onResume()
    }

    fun onPause() {
        requireMainThread()
        if (!disposed) webView.onPause()
    }

    /** Idempotent. Removes the JS interface, cancels pending actions, detaches and destroys the view. */
    fun dispose() {
        requireMainThread()
        if (disposed) return
        disposed = true
        bridge.dispose()
        (webView.parent as? ViewGroup)?.removeView(webView)
        webView.removeAllViews()
        webView.destroy()
    }

    private fun requireMainThread() {
        check(Looper.myLooper() == Looper.getMainLooper()) { "Must run on the main thread" }
    }
}
