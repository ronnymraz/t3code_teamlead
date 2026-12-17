import { Image, type ImageRef } from "expo-image";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ComponentRef,
  type ReactNode,
} from "react";
import { useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, {
  Easing,
  useAnimatedStyle,
  useReducedMotion,
  useSharedValue,
  withTiming,
  type SharedValue,
} from "react-native-reanimated";

import { useLaunchSplashHidden } from "../../lib/launch-splash";
import { useControlTheme } from "./useControlTheme";

const sources = {
  dark: require("../../../assets/splash/welcome-dark.png"),
  light: require("../../../assets/splash/welcome-light.png"),
};

type Scheme = keyof typeof sources;
const decoded: Partial<Record<Scheme, ImageRef>> = {};

export async function preloadWelcomeArt(scheme: Scheme) {
  decoded[scheme] ??= await Image.loadAsync(sources[scheme]);
}

type Placement = { y: number; scale: number };

/**
 * Moves the art from where the iOS launch splash drew frame 0 into its slot. It mounts once the
 * slot is measured, so its first style is already the splash placement. The scale only shrinks
 * towards 1: a scale below 1 anywhere above the images makes iOS draw them soft.
 */
function SplashLift({
  from,
  clock,
  children,
}: {
  from: Placement;
  clock: SharedValue<number>;
  children: ReactNode;
}) {
  const style = useAnimatedStyle(() => {
    const lift = 1 - clock.get();
    return {
      transform: [{ translateY: from.y * lift }, { scale: 1 + (from.scale - 1) * lift }],
    };
  });
  return <Animated.View style={[{ flex: 1, overflow: "hidden" }, style]}>{children}</Animated.View>;
}

export function WelcomeIntro({ children }: { children: ReactNode }) {
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const availableHeight = window.height - insets.top - insets.bottom;
  const width = Math.max(
    0,
    Math.min(window.width, 600, (Math.max(140, availableHeight - 322) * 640) / 380),
  );
  const reduced = useReducedMotion();
  const clock = useSharedValue(reduced ? 1 : 0);
  const { colorScheme } = useControlTheme();
  const [ready, setReady] = useState(() => decoded[colorScheme] !== undefined);
  const art = useRef<ComponentRef<typeof View>>(null);
  // Where the iOS launch splash drew frame 0: full window width, centred in the window.
  const [fromSplash, setFromSplash] = useState<Placement | null>(null);
  const contentStyle = useAnimatedStyle(() => ({ opacity: clock.get() }));
  const splashHidden = useLaunchSplashHidden();

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Measure the slot before the first paint so Welcome's first frame sits exactly on the launch splash.
  useLayoutEffect(() => {
    // Both frames are centred on the window. The Duo's side rail can change its safe area
    // during presentation, so only measure the vertical distance to the slot.
    if (reduced || width <= 0 || clock.get() > 0) return;
    art.current?.measureInWindow((_, y, w, h) => {
      if (w <= 0) return;
      setFromSplash({
        y: window.height / 2 - (y + h / 2),
        scale: window.width / w,
      });
    });
  }, [clock, reduced, width, window.height, window.width]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Start the native clock once frame 0 is drawn and the splash is gone; the timer keeps missing artwork from holding sign-in.
  useEffect(() => {
    if (!ready) {
      const timeout = setTimeout(() => setReady(true), 1000);
      return () => clearTimeout(timeout);
    }
    if (fromSplash && splashHidden && !reduced) {
      clock.set(withTiming(1, { duration: 800, easing: Easing.inOut(Easing.ease) }));
    }
  }, [clock, fromSplash, ready, reduced, splashHidden]);

  const artwork = (
    <Image
      accessible={false}
      source={decoded[colorScheme] ?? sources[colorScheme]}
      contentFit="contain"
      allowDownscaling={false}
      transition={null}
      onLoadEnd={() => setReady(true)}
      style={{ flex: 1 }}
    />
  );
  return (
    <>
      {/* Measured untransformed: measureInWindow reports transformed bounds. */}
      <View ref={art} pointerEvents="none" style={{ width, height: (width * 380) / 640 }}>
        {reduced ? (
          <View style={{ flex: 1, overflow: "hidden" }}>{artwork}</View>
        ) : fromSplash ? (
          // A new placement remounts the lift so its first style is that placement.
          <SplashLift key={`${fromSplash.y}:${fromSplash.scale}`} from={fromSplash} clock={clock}>
            {artwork}
          </SplashLift>
        ) : null}
      </View>
      <Animated.View className="mt-4 w-full max-w-[432px] items-center px-6" style={contentStyle}>
        {children}
      </Animated.View>
    </>
  );
}
