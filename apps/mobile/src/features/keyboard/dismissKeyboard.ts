import { Keyboard, Platform } from "react-native";
import { KeyboardController } from "react-native-keyboard-controller";

/**
 * `Keyboard.dismiss()` only blurs inputs React Native registered, and Android's native composer
 * editor is not one. The keyboard controller blurs whichever `EditText` holds focus.
 */
export function dismissKeyboard(): void {
  Keyboard.dismiss();
  if (Platform.OS === "android") void KeyboardController.dismiss();
}
