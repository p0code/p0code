import { useGT } from "gt-react-native";
import { useRef, useState } from "react";
import { Modal, Pressable, View, type GestureResponderEvent } from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";
import Svg, { Path, Rect } from "react-native-svg";

import { SymbolView } from "../../components/ui/AppSymbol";
import * as Dialog from "../../components/ui/Dialog";
import { IconButton } from "../../components/ui/IconButton";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { uuidv4 } from "../../lib/uuid";

interface Stroke {
  readonly id: number;
  readonly color: string;
  readonly path: string;
}

interface Size {
  readonly width: number;
  readonly height: number;
}

async function withDrawingFile(source: Svg, attach: (uri: string) => Promise<boolean>) {
  const base64 = await new Promise<string>((resolve) => source.toDataURL(resolve));
  if (!base64) throw new Error("Empty drawing");
  const { File, Paths } = await import("expo-file-system");
  const file = new File(Paths.cache, `drawing-${uuidv4()}.png`);
  file.create();
  try {
    // The SVG module wraps base64 on iOS. Image intake copies the PNG into the draft.
    await file.write(base64.replace(/\s/g, ""), { encoding: "base64" });
    return await attach(file.uri);
  } finally {
    try {
      if (file.exists) file.delete();
    } catch {
      // A cache cleanup failure must not cause the same drawing to be attached twice.
    }
  }
}

export function ComposerDrawing(props: {
  readonly onClose: () => void;
  readonly onAttach: (uris: ReadonlyArray<string>) => Promise<boolean>;
}) {
  const gt = useGT();
  const svg = useRef<Svg>(null);
  const [paper, setPaper] = useState<Size | null>(null);
  const [area, setArea] = useState<Size | null>(null);
  const [color, setColor] = useState("#000000");
  const [allStrokes, setAllStrokes] = useState<ReadonlyArray<Stroke>>([]);
  const [undone, setUndone] = useState(0);
  const strokes = undone ? allStrokes.slice(0, -undone) : allStrokes;
  const [saving, setSaving] = useState(false);
  const nextStrokeId = useRef(0);
  const pointer = useRef<number | null>(null);
  const swatches = [
    ["#000000", gt({ context: "stroke color" })`Black`],
    ["#2563eb", gt({ context: "stroke color" })`Blue`],
    ["#ef4444", gt({ context: "stroke color" })`Red`],
    ["#15803d", gt({ context: "stroke color" })`Green`],
  ] as const;

  const cancel = () => {
    if (saving) return;
    if (strokes.length === 0) {
      props.onClose();
      return;
    }
    Dialog.confirm({
      title: gt`Discard drawing?`,
      confirmText: gt`Discard`,
      destructive: true,
      onConfirm: props.onClose,
    });
  };

  const attach = async () => {
    const source = svg.current;
    if (!source || !strokes.length || saving || pointer.current !== null) return;
    setSaving(true);
    // The composer can change drafts while the native renderer is exporting.
    const attached = await withDrawingFile(
      source,
      async (uri) => svg.current === source && props.onAttach([uri]),
    ).catch(() => {
      if (svg.current === source) Dialog.alert(gt`Could not attach file`, gt`Try again.`);
      return false;
    });
    setSaving(false);
    if (attached && svg.current === source) props.onClose();
  };

  // Keep the original page proportions when the device rotates or a split pane changes size.
  const scale = paper && area ? Math.min(area.width / paper.width, area.height / paper.height) : 1;
  const point = ({ nativeEvent }: GestureResponderEvent) =>
    `${Math.round(nativeEvent.locationX / scale)} ${Math.round(nativeEvent.locationY / scale)}`;
  const draw = (event: GestureResponderEvent) => {
    if (pointer.current !== event.nativeEvent.identifier) return;
    const next = point(event);
    setAllStrokes((current) => {
      const last = current.at(-1);
      if (!last || last.path.endsWith("L" + next)) return current;
      return [...current.slice(0, -1), { ...last, path: last.path + "L" + next }];
    });
  };

  return (
    <Modal visible animationType="slide" presentationStyle="fullScreen" onRequestClose={cancel}>
      <SafeAreaProvider style={{ flex: 1 }}>
        <View className="flex-1 bg-screen">
          <SafeAreaView style={{ flex: 1 }}>
            <SheetHeader
              presentation="inline"
              title={gt({ context: "drawing tool, freehand pen" })`Draw`}
              onCancel={cancel}
              confirm={{
                label: gt`Attach to chat`,
                disabled: strokes.length === 0,
                loading: saving,
                onPress: () => void attach(),
              }}
            />
            <View
              className="mx-3 flex-1 items-center justify-center"
              onLayout={({
                nativeEvent: {
                  layout: { width, height },
                },
              }) => {
                if (width <= 0 || height <= 0) return;
                setArea({ width, height });
                setPaper((current) => current ?? { width, height });
              }}
            >
              {paper && (
                <View
                  className="overflow-hidden rounded-xl border border-border"
                  style={{ width: paper.width * scale, height: paper.height * scale }}
                  onStartShouldSetResponder={() => !saving}
                  onResponderGrant={(event) => {
                    pointer.current = event.nativeEvent.identifier;
                    const start = point(event);
                    const id = ++nextStrokeId.current;
                    setUndone(0);
                    setAllStrokes((current) => [
                      ...(undone ? current.slice(0, -undone) : current),
                      { id, color, path: `M${start}l0.01 0` },
                    ]);
                  }}
                  onResponderMove={draw}
                  onResponderRelease={(event) => {
                    draw(event);
                    pointer.current = null;
                  }}
                  onResponderTerminate={() => {
                    pointer.current = null;
                  }}
                >
                  <Svg
                    pointerEvents="none"
                    ref={svg}
                    width="100%"
                    height="100%"
                    viewBox={`0 0 ${paper.width} ${paper.height}`}
                  >
                    <Rect width={paper.width} height={paper.height} fill="#ffffff" />
                    {strokes.map((stroke) => (
                      <Path
                        key={stroke.id}
                        d={stroke.path}
                        stroke={stroke.color}
                        fill="none"
                        strokeWidth={3}
                        strokeLinecap="round"
                        strokeLinejoin="round"
                      />
                    ))}
                  </Svg>
                </View>
              )}
            </View>
            <View className="flex-row items-center justify-center gap-1 py-3">
              {swatches.map(([value, label]) => (
                <Pressable
                  key={value}
                  accessibilityRole="radio"
                  accessibilityLabel={label}
                  accessibilityState={{ checked: value === color }}
                  disabled={saving}
                  onPress={() => setColor(value)}
                  className="size-11 items-center justify-center"
                >
                  <View
                    className="size-7 items-center justify-center rounded-full border border-border"
                    style={{ backgroundColor: value }}
                  >
                    {value === color && (
                      <SymbolView name="checkmark" size={18} tintColorClassName="accent-white" />
                    )}
                  </View>
                </Pressable>
              ))}
              <IconButton
                icon="arrow.uturn.backward"
                accessibilityLabel={gt`Undo`}
                disabled={saving || !strokes.length}
                onPress={() => {
                  if (pointer.current === null) setUndone(undone + 1);
                }}
              />
              <IconButton
                icon="arrow.uturn.forward"
                accessibilityLabel={gt`Redo`}
                disabled={saving || undone === 0}
                onPress={() => {
                  if (pointer.current === null) setUndone(undone - 1);
                }}
              />
            </View>
          </SafeAreaView>
        </View>
      </SafeAreaProvider>
    </Modal>
  );
}
