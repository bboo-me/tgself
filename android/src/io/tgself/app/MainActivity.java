package io.tgself.app;

import android.Manifest;
import android.app.Activity;
import android.app.DownloadManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import android.text.InputType;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayInputStream;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * tgself для Android: оболочка над веб-интерфейсом сервера.
 * Добавляет то, чего не умеет обычный браузер по http через VPN:
 * «Поделиться» из других приложений, загрузку в «Загрузки», уведомления.
 */
public class MainActivity extends Activity {
    private static final int REQ_FILES = 1;
    private static final String CHANNEL = "messages";

    private SharedPreferences prefs;
    private WebView web;
    private String server;
    private ValueCallback<Uri[]> fileCallback;

    /** Файлы, присланные через «Поделиться». Доступны странице по /__share/{id}/{index}. */
    private static class SharedFile { Uri uri; String name; long size; String mime; }
    private final Map<String, List<SharedFile>> shares = new HashMap<>();
    private String pendingShareId;
    private String pendingText;
    private int shareCounter = 0;
    private int notifyId = 100;

    @Override
    protected void onCreate(Bundle state) {
        super.onCreate(state);
        prefs = getSharedPreferences("tgself", MODE_PRIVATE);
        server = prefs.getString("server", null);
        createChannel();
        if (Build.VERSION.SDK_INT >= 33
                && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 2);
        }
        handleIntent(getIntent());
        if (server == null) showSetup(null);
        else showWeb();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (handleIntent(intent) && web != null) {
            web.evaluateJavascript("window.onAndroidShare && onAndroidShare()", null);
        }
    }

    // ------------------------------------------------------------ экран адреса сервера

    private void showSetup(String error) {
        if (web != null) {
            ((ViewGroup) web.getParent()).removeView(web);
            web.destroy();
            web = null;
        }
        int pad = dp(24);
        LinearLayout box = new LinearLayout(this);
        box.setOrientation(LinearLayout.VERTICAL);
        box.setGravity(Gravity.CENTER_VERTICAL);
        box.setPadding(pad, pad, pad, pad);

        TextView title = new TextView(this);
        title.setText("tgself");
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 28);
        title.setTextColor(Color.parseColor("#2B6FDB"));
        box.addView(title);

        TextView hint = new TextView(this);
        hint.setText("Адрес вашего сервера. Если сервер доступен только через VPN (xray), сначала включите VPN.");
        hint.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        hint.setPadding(0, dp(8), 0, dp(16));
        box.addView(hint);

        final EditText input = new EditText(this);
        input.setHint("http://IP-сервера:8080");
        input.setSingleLine(true);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setImeOptions(EditorInfo.IME_ACTION_GO);
        if (server != null) input.setText(server);
        box.addView(input);

        if (error != null) {
            TextView err = new TextView(this);
            err.setText(error);
            err.setTextColor(Color.parseColor("#C93B3B"));
            err.setPadding(0, dp(8), 0, 0);
            box.addView(err);
        }

        Button go = new Button(this);
        go.setText("Подключиться");
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(16);
        box.addView(go, lp);

        Runnable save = () -> {
            String s = input.getText().toString().trim();
            if (s.isEmpty()) return;
            if (!s.startsWith("http://") && !s.startsWith("https://")) s = "http://" + s;
            while (s.endsWith("/")) s = s.substring(0, s.length() - 1);
            server = s;
            prefs.edit().putString("server", s).apply();
            showWeb();
        };
        go.setOnClickListener(v -> save.run());
        input.setOnEditorActionListener((v, id, ev) -> { save.run(); return true; });
        setContentView(box);
    }

    // ------------------------------------------------------------ WebView

    @SuppressWarnings("SetJavaScriptEnabled")
    private void showWeb() {
        web = new WebView(this);
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setAllowFileAccess(false);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setSupportMultipleWindows(false);
        s.setUserAgentString(s.getUserAgentString() + " tgself-android/1");
        CookieManager.getInstance().setAcceptCookie(true);
        web.addJavascriptInterface(new Bridge(), "Android");

        web.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                if (isOurs(u)) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (ActivityNotFoundException ignored) { }
                return true;
            }

            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                if (isOurs(u) && u.getPath() != null && u.getPath().startsWith("/__share/")) {
                    return serveShared(u);
                }
                return null;
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError err) {
                if (req.isForMainFrame()) showOffline(String.valueOf(err.getDescription()));
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                CookieManager.getInstance().flush();
            }
        });

        web.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onShowFileChooser(WebView v, ValueCallback<Uri[]> cb, FileChooserParams p) {
                if (fileCallback != null) fileCallback.onReceiveValue(null);
                fileCallback = cb;
                Intent i = new Intent(Intent.ACTION_GET_CONTENT);
                i.addCategory(Intent.CATEGORY_OPENABLE);
                i.setType("*/*");
                i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, p.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                try {
                    startActivityForResult(Intent.createChooser(i, "Выберите файлы"), REQ_FILES);
                } catch (ActivityNotFoundException e) {
                    fileCallback = null;
                    return false;
                }
                return true;
            }
        });

        web.setDownloadListener((url, ua, disposition, mime, length) -> download(url, mime));
        setContentView(web);
        web.loadUrl(server + "/");
    }

    private boolean isOurs(Uri u) {
        Uri s = Uri.parse(server);
        return u.getHost() != null && u.getHost().equals(s.getHost()) && u.getPort() == s.getPort();
    }

    private void showOffline(String reason) {
        String html = "<html><head><meta name='viewport' content='width=device-width,initial-scale=1'>"
                + "<style>body{font-family:sans-serif;padding:32px;color:#555}@media(prefers-color-scheme:dark){body{background:#0f1216;color:#aaa}}"
                + "button{font-size:16px;padding:12px 18px;margin:8px 8px 0 0;border-radius:10px;border:0;background:#2b6fdb;color:#fff}"
                + "button.s{background:#8883}</style></head><body><h2>Нет связи с сервером</h2>"
                + "<p>" + escape(server) + "</p><p>Проверьте, что VPN включён.</p><p style='font-size:12px'>" + escape(reason) + "</p>"
                + "<button onclick='Android.retry()'>Повторить</button>"
                + "<button class='s' onclick='Android.changeServer()'>Сменить сервер</button></body></html>";
        web.loadDataWithBaseURL(server + "/__offline", html, "text/html", "utf-8", null);
    }

    private static String escape(String s) {
        return s == null ? "" : s.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;");
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        if (web == null) { super.onBackPressed(); return; }
        web.evaluateJavascript("window.appBack ? appBack() : false", v -> {
            if (!"true".equals(v)) moveTaskToBack(true);
        });
    }

    @Override
    protected void onActivityResult(int req, int res, Intent data) {
        if (req != REQ_FILES || fileCallback == null) { super.onActivityResult(req, res, data); return; }
        Uri[] result = null;
        if (res == RESULT_OK && data != null) {
            if (data.getClipData() != null) {
                ClipData c = data.getClipData();
                result = new Uri[c.getItemCount()];
                for (int i = 0; i < c.getItemCount(); i++) result[i] = c.getItemAt(i).getUri();
            } else if (data.getData() != null) {
                result = new Uri[]{data.getData()};
            }
        }
        fileCallback.onReceiveValue(result);
        fileCallback = null;
    }

    // ------------------------------------------------------------ скачивание

    private void download(String url, String mime) {
        try {
            Uri u = Uri.parse(url);
            List<String> seg = u.getPathSegments();
            String name = seg.size() >= 4 ? seg.get(3) : "file";
            name = name.replace('/', '_').replace('\\', '_');
            DownloadManager.Request r = new DownloadManager.Request(u);
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null) r.addRequestHeader("Cookie", cookie);
            if (mime != null) r.setMimeType(mime);
            r.setTitle(name);
            r.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            r.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "tgself/" + name);
            ((DownloadManager) getSystemService(DOWNLOAD_SERVICE)).enqueue(r);
            Toast.makeText(this, "Скачивается: " + name, Toast.LENGTH_SHORT).show();
        } catch (Exception e) {
            Toast.makeText(this, "Не удалось скачать: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    // ------------------------------------------------------------ «Поделиться»

    /** Разбирает ACTION_SEND / SEND_MULTIPLE. true — есть что отправить. */
    @SuppressWarnings("deprecation")
    private boolean handleIntent(Intent intent) {
        if (intent == null) return false;
        String action = intent.getAction();
        if (!Intent.ACTION_SEND.equals(action) && !Intent.ACTION_SEND_MULTIPLE.equals(action)) return false;
        List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri u = intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (u != null) uris.add(u);
        } else {
            ArrayList<Uri> list = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        }
        List<SharedFile> files = new ArrayList<>();
        for (Uri u : uris) {
            SharedFile f = describe(u);
            if (f != null) files.add(f);
        }
        String text = intent.getStringExtra(Intent.EXTRA_TEXT);
        String subject = intent.getStringExtra(Intent.EXTRA_SUBJECT);
        if (text != null && subject != null && !text.contains(subject)) text = subject + "\n" + text;
        if (files.isEmpty() && (text == null || text.trim().isEmpty())) return false;
        String id = "s" + (++shareCounter);
        shares.put(id, files);
        pendingShareId = id;
        pendingText = text;
        intent.setAction(null); // не обрабатывать повторно при пересоздании
        return true;
    }

    private SharedFile describe(Uri u) {
        SharedFile f = new SharedFile();
        f.uri = u;
        f.name = "file";
        f.size = -1;
        try (Cursor c = getContentResolver().query(u, null, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                int si = c.getColumnIndex(OpenableColumns.SIZE);
                if (ni >= 0 && !c.isNull(ni)) f.name = c.getString(ni);
                if (si >= 0 && !c.isNull(si)) f.size = c.getLong(si);
            }
        } catch (Exception ignored) { }
        if (f.size < 0) {
            try (ParcelFileDescriptor pfd = getContentResolver().openFileDescriptor(u, "r")) {
                if (pfd != null) f.size = pfd.getStatSize();
            } catch (Exception ignored) { }
        }
        if (f.size < 0) return null; // размер неизвестен — такой поток не отправить частями
        f.mime = getContentResolver().getType(u);
        if (f.mime == null) f.mime = "application/octet-stream";
        return f;
    }

    /** Отдаёт странице кусок присланного файла: /__share/{id}/{index}?start=&end= */
    private WebResourceResponse serveShared(Uri u) {
        try {
            List<String> seg = u.getPathSegments(); // ["__share", id, index]
            List<SharedFile> files = shares.get(seg.get(1));
            SharedFile f = files.get(Integer.parseInt(seg.get(2)));
            long start = Long.parseLong(u.getQueryParameter("start"));
            long end = Math.min(Long.parseLong(u.getQueryParameter("end")), f.size);
            int len = (int) Math.max(0, end - start);
            if (len > 64 * 1024 * 1024) throw new IOException("chunk too large");
            byte[] buf = new byte[len];
            try (ParcelFileDescriptor pfd = getContentResolver().openFileDescriptor(f.uri, "r");
                 FileInputStream in = new FileInputStream(pfd.getFileDescriptor())) {
                try {
                    in.getChannel().position(start);
                } catch (Exception notSeekable) {
                    long skipped = 0;
                    while (skipped < start) {
                        long k = in.skip(start - skipped);
                        if (k <= 0) throw new IOException("cannot skip");
                        skipped += k;
                    }
                }
                int off = 0;
                while (off < len) {
                    int n = in.read(buf, off, len - off);
                    if (n < 0) break;
                    off += n;
                }
                if (off != len) throw new IOException("short read");
            }
            Map<String, String> h = new HashMap<>();
            h.put("Cache-Control", "no-store");
            return new WebResourceResponse("application/octet-stream", null, 200, "OK", h,
                    new ByteArrayInputStream(buf));
        } catch (Exception e) {
            InputStream empty = new ByteArrayInputStream(new byte[0]);
            return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", new HashMap<>(), empty);
        }
    }

    // ------------------------------------------------------------ уведомления

    private void createChannel() {
        NotificationChannel ch = new NotificationChannel(CHANNEL, "Сообщения", NotificationManager.IMPORTANCE_DEFAULT);
        ((NotificationManager) getSystemService(NOTIFICATION_SERVICE)).createNotificationChannel(ch);
    }

    private void showNotification(String title, String text) {
        Intent open = new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP);
        PendingIntent pi = PendingIntent.getActivity(this, 0, open,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification n = new Notification.Builder(this, CHANNEL)
                .setSmallIcon(android.R.drawable.stat_notify_chat)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setContentIntent(pi)
                .setAutoCancel(true)
                .build();
        try {
            ((NotificationManager) getSystemService(NOTIFICATION_SERVICE)).notify(notifyId++, n);
        } catch (SecurityException ignored) { }
    }

    private int dp(int v) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v, getResources().getDisplayMetrics());
    }

    // ------------------------------------------------------------ мост для страницы (window.Android)

    private class Bridge {
        @JavascriptInterface
        public String getShare() {
            if (pendingShareId == null) return "null";
            try {
                JSONObject o = new JSONObject();
                o.put("id", pendingShareId);
                if (pendingText != null) o.put("text", pendingText);
                JSONArray arr = new JSONArray();
                for (SharedFile f : shares.get(pendingShareId)) {
                    JSONObject j = new JSONObject();
                    j.put("name", f.name);
                    j.put("size", f.size);
                    j.put("mime", f.mime);
                    arr.put(j);
                }
                o.put("files", arr);
                return o.toString();
            } catch (Exception e) {
                return "null";
            }
        }

        /** Помечает присланное как разобранное; сами файлы остаются доступны до конца загрузки. */
        @JavascriptInterface
        public void clearShare() {
            pendingShareId = null;
            pendingText = null;
        }

        @JavascriptInterface
        public void copy(String text) {
            ClipboardManager cm = (ClipboardManager) getSystemService(Context.CLIPBOARD_SERVICE);
            cm.setPrimaryClip(ClipData.newPlainText("tgself", text));
        }

        @JavascriptInterface
        public void notify(String title, String text) {
            runOnUiThread(() -> showNotification(title, text));
        }

        @JavascriptInterface
        public void retry() {
            runOnUiThread(() -> { if (web != null) web.loadUrl(server + "/"); });
        }

        @JavascriptInterface
        public void changeServer() {
            runOnUiThread(() -> showSetup(null));
        }
    }
}
