package dev.bizzi.app;

import android.os.Bundle;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(BizziUiPlugin.class);
        bridgeBuilder.addWebViewListener(BizziUiPlugin.webViewListener());
        // Which ui this launch serves (a downloaded layer or the bundled one), before the Bridge reads it.
        BizziUiPlugin.prepareLaunch(this);
        super.onCreate(savedInstanceState);
    }
}
