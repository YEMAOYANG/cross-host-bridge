package com.ddjsq.activity.integration

import android.app.Activity
import android.content.Intent
import android.widget.Toast
import com.ddjsq.activity.bridge.ActivityBridgeFailure
import com.ddjsq.activity.bridge.ActivityNavigationService
import com.ddjsq.activity.bridge.ActivityPage

/** Prepare on the main thread, validate now, and return the actual navigation for after the JS reply. */
typealias ActivityPagePreparation = (source: String?) -> (() -> Unit)

/**
 * Bind only real host capabilities. A null callback means the page/action is not supported.
 * Preparation must not navigate. The returned action is invoked once, after the JS acceptance reply.
 */
class ActivityNavigationAdapter(
    prepareAccelerator: ActivityPagePreparation? = null,
    prepareMembership: ActivityPagePreparation? = null,
    private val prepareCloseAction: (() -> (() -> Unit))? = null
) : ActivityNavigationService {
    private val pagePreparations: Map<ActivityPage, ActivityPagePreparation> = buildMap {
        if (prepareAccelerator != null) put(ActivityPage.ACCELERATOR, prepareAccelerator)
        if (prepareMembership != null) put(ActivityPage.MEMBERSHIP, prepareMembership)
    }

    override val supportedPages: Set<ActivityPage> = pagePreparations.keys.toSet()
    override val canClose: Boolean = prepareCloseAction != null

    override fun prepareOpenPage(page: ActivityPage, source: String?): () -> Unit {
        val prepare = pagePreparations[page]
            ?: throw ActivityBridgeFailure("UNSUPPORTED_METHOD", "当前客户端暂不支持此页面")
        return prepare(source)
    }

    override fun prepareClose(): () -> Unit {
        val prepare = prepareCloseAction
            ?: throw ActivityBridgeFailure("UNSUPPORTED_METHOD", "当前客户端暂不支持关闭活动页")
        return prepare()
    }

    companion object {
        /**
         * Optional adapter for a dedicated Activity. Supply real explicit in-app Intent factories.
         * A factory can add the source extra expected by the app's destination; this adapter does not
         * invent an extra key or route name. Set closeActivityOnRequest=false if finish() is not correct.
         */
        fun forActivity(
            activity: Activity,
            acceleratorIntent: ((String?) -> Intent)? = null,
            membershipIntent: ((String?) -> Intent)? = null,
            closeActivityOnRequest: Boolean = true
        ): ActivityNavigationAdapter {
            fun ensureAlive() {
                if (activity.isFinishing || activity.isDestroyed) {
                    throw ActivityBridgeFailure("NATIVE_ERROR", "活动页面已关闭，请重新打开")
                }
            }

            fun prepareIntent(factory: ((String?) -> Intent)?): ActivityPagePreparation? {
                if (factory == null) return null
                return { source ->
                    ensureAlive()
                    val intent = Intent(factory(source))
                    val target = intent.component
                    if (target == null || target.packageName != activity.packageName ||
                        intent.resolveActivity(activity.packageManager) == null) {
                        throw ActivityBridgeFailure("NATIVE_ERROR", "目标页面暂不可用")
                    }
                    val launch: () -> Unit = {
                        // Acceptance has already been returned. Any late failure belongs to native UI.
                        try {
                            ensureAlive()
                            activity.startActivity(intent)
                        } catch (_: Exception) {
                            Toast.makeText(activity.applicationContext, "暂时无法打开页面，请重试", Toast.LENGTH_SHORT).show()
                        }
                    }
                    launch
                }
            }

            val close: (() -> (() -> Unit))? = if (closeActivityOnRequest) {
                {
                    ensureAlive()
                    val finish: () -> Unit = { activity.finish() }
                    finish
                }
            } else null

            return ActivityNavigationAdapter(
                prepareAccelerator = prepareIntent(acceleratorIntent),
                prepareMembership = prepareIntent(membershipIntent),
                prepareCloseAction = close
            )
        }
    }
}
