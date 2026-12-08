# Include in the host application release ProGuard/R8 configuration.
# The shared H5 SDK calls this method through WebView reflection.
-keepattributes RuntimeVisibleAnnotations
-keepclassmembers class dev.crosshost.bridge.HostBridge {
    @android.webkit.JavascriptInterface public <methods>;
}
