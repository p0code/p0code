const { withAppBuildGradle } = require("expo/config-plugins");

// Expo's local release template signs with its sample debug key. Distribution
// builds are signed separately, without handing the release key to Gradle.
module.exports = function withStandaloneApk(config) {
  return withAppBuildGradle(config, (mod) => {
    const source = mod.modResults.contents;
    const pattern = /(\n        release \{[^}]*?signingConfig )(?:signingConfigs\.debug|null)/;
    if (!pattern.test(source)) throw new Error("Check the Expo release signing configuration.");
    mod.modResults.contents = source.replace(pattern, "$1null");
    return mod;
  });
};
