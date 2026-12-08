package dev.bizzi.app;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * Loads native-bridge.js before anything else in a staged ui's index.html. A Java copy of
 * apps/mobile/scripts/inject.ts (the build-time step for the bundled ui); test/native.test.ts keeps the two
 * in step. A ui layer is the plain packages/ui/dist, so the phone adds the bridge when it stages one.
 */
public final class BridgeInjector {

    public static final String BRIDGE_FILE = "native-bridge.js";
    static final String MARKER = "data-bizzi-native-bridge";

    private static final Pattern SCRIPT = Pattern.compile("<script\\b", Pattern.CASE_INSENSITIVE);
    private static final Pattern HEAD_END = Pattern.compile("</head\\s*>", Pattern.CASE_INSENSITIVE);

    private BridgeInjector() {}

    /** Same output as injectBridgeScript(html) in scripts/inject.ts; throws when there's nowhere to put it. */
    public static String inject(String html) {
        if (html.contains(MARKER)) return html;
        String tag = "<script src=\"./" + BRIDGE_FILE + "\" " + MARKER + "></script>";
        Matcher m = SCRIPT.matcher(html);
        if (m.find()) {
            int at = m.start();
            String indent = leadingIndent(html, at);
            return html.substring(0, at) + tag + "\n" + indent + html.substring(at);
        }
        m = HEAD_END.matcher(html);
        if (m.find()) {
            int at = m.start();
            String indent = leadingIndent(html, at);
            return html.substring(0, at) + "  " + tag + "\n" + indent + html.substring(at);
        }
        throw new IllegalArgumentException("index.html has no <script> tag and no </head>");
    }

    private static String leadingIndent(String html, int index) {
        int lineStart = html.lastIndexOf('\n', index - 1) + 1;
        String prefix = html.substring(lineStart, index);
        return prefix.matches("[ \\t]*") ? prefix : "";
    }
}
