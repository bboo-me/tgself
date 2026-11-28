#!/usr/bin/env bash
# Сборка APK без Gradle: aapt2 + javac + d8 + apksigner.
# Нужны: JDK 17 (JAVA_HOME или java в PATH) и Android SDK с
#   platforms;android-34 и build-tools;34.0.0 (ANDROID_HOME).
set -euo pipefail
cd "$(dirname "$0")"
: "${ANDROID_HOME:?укажите ANDROID_HOME}"
VERSION_CODE=${VERSION_CODE:-1}
VERSION_NAME=${VERSION_NAME:-1.0}
BT="$ANDROID_HOME/build-tools/34.0.0"
PJ="$ANDROID_HOME/platforms/android-34/android.jar"
JAVA_BIN="${JAVA_HOME:+$JAVA_HOME/bin/}"

rm -rf build && mkdir -p build/gen build/classes build/dex
"$BT/aapt2" compile --dir res -o build/res.zip
"$BT/aapt2" link -o build/base.apk -I "$PJ" --manifest AndroidManifest.xml \
  --java build/gen build/res.zip --min-sdk-version 29 --target-sdk-version 34 \
  --version-code "$VERSION_CODE" --version-name "$VERSION_NAME"
"${JAVA_BIN}javac" -nowarn -Xlint:-options -source 8 -target 8 -encoding UTF-8 \
  -bootclasspath "$PJ:$BT/core-lambda-stubs.jar" -d build/classes $(find src build/gen -name '*.java')
"$BT/d8" --release --min-api 29 --lib "$PJ" --output build/dex $(find build/classes -name '*.class')
cp build/base.apk build/unsigned.apk
python3 - <<'PY'
import zipfile
with zipfile.ZipFile("build/unsigned.apk", "a", zipfile.ZIP_DEFLATED) as z:
    z.write("build/dex/classes.dex", "classes.dex")
PY
"$BT/zipalign" -f -p 4 build/unsigned.apk build/aligned.apk
# Ключ подписи создаётся один раз. Храните keystore.jks: без него обновление
# поверх установленного приложения не встанет (придётся удалять и ставить заново).
if [ ! -f keystore.jks ]; then
  "${JAVA_BIN}keytool" -genkeypair -keystore keystore.jks -storepass tgself -keypass tgself \
    -alias tgself -keyalg RSA -keysize 2048 -validity 20000 -dname "CN=tgself" >/dev/null 2>&1
fi
"$BT/apksigner" sign --ks keystore.jks --ks-pass pass:tgself --key-pass pass:tgself \
  --out tgself.apk build/aligned.apk
echo "Готово: $(pwd)/tgself.apk"
