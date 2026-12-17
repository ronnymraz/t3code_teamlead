import type { ReactNode } from "react";
import { Image, View } from "nitro-ui-renderer";
import dark from "../../../../mobile/assets/splash/welcome-dark.png";
import light from "../../../../mobile/assets/splash/welcome-light.png";

export function WelcomeIntro({
  width,
  scheme,
  children,
}: {
  width: number;
  scheme: "light" | "dark";
  children: ReactNode;
}) {
  return (
    <>
      <Image
        image={scheme === "dark" ? dark : light}
        resizeMode="contain"
        layout={{ width, height: (width * 380) / 640 }}
      />
      <View
        layout={{
          width: "100%",
          maxWidth: 432,
          marginTop: 16,
          alignItems: "center",
          paddingLeft: 24,
          paddingRight: 24,
        }}
      >
        {children}
      </View>
    </>
  );
}
