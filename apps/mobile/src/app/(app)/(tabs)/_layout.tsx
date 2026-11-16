import { Tabs } from "expo-router";

type BottomTabBarProps = Parameters<NonNullable<React.ComponentProps<typeof Tabs>["tabBar"]>>[0];
import { GitPullRequest, House, List, Map as MapIcon, Plus, User, type LucideIcon } from "lucide-react-native";
import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Animated, Pressable, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import QuickActionsSheet from "../../../components/quick-actions-sheet";
import { Text } from "../../../components/ui";
import { haptic } from "../../../lib/haptics";
import { radius, TOUCH, useTheme } from "../../../lib/theme";
import { useJobs, useReview, useSession, useSync } from "../../../state/app";

/*
 * The floating tab bar, as in Majimap's field app: a rounded card with the quick-actions "+" in the
 * middle. Tabs: Home (jobs, readings, sync), Map, [+], Assets, Review (only with `gis:post`) and
 * Profile. Map and Assets need GIS; Review needs the right to post. Hidden tabs stay routable, so
 * deep links such as /review keep working.
 */
const TABS: Record<string, { label: string; icon: LucideIcon }> = {
  index: { label: "Home", icon: House },
  map: { label: "Map", icon: MapIcon },
  assets: { label: "Assets", icon: List },
  review: { label: "Review", icon: GitPullRequest },
  profile: { label: "Profile", icon: User },
};

/** Brand tint behind the active tab. It fades (no slide), so the next tap can interrupt it at any frame. */
function Tint({ on, reduce }: { on: boolean; reduce: boolean }) {
  const { c } = useTheme();
  const v = useRef(new Animated.Value(on ? 1 : 0)).current;
  useEffect(() => {
    Animated.timing(v, { toValue: on ? 1 : 0, duration: reduce ? 0 : 180, useNativeDriver: true }).start();
  }, [on, reduce, v]);
  return <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { borderRadius: radius["2xl"], backgroundColor: c.accent, opacity: v }]} />;
}

function Badge({ count }: { count: number }) {
  const { c } = useTheme();
  if (count <= 0) return null;
  return (
    <View style={{ position: "absolute", top: 4, right: "50%", marginRight: -24, minWidth: 18, height: 18, alignItems: "center", justifyContent: "center", borderRadius: 9, backgroundColor: c.destructive, paddingHorizontal: 4 }}>
      <Text v="caption" bold mono style={{ fontSize: 11, lineHeight: 14, color: c.destructiveForeground }}>
        {count > 99 ? "99+" : count}
      </Text>
    </View>
  );
}

function TabBar({ state, navigateToTab, canAdd, counts, shown }: BottomTabBarProps & { canAdd: boolean; counts: Record<string, number>; shown: string[] }) {
  const { c } = useTheme();
  const insets = useSafeAreaInsets();
  const [open, setOpen] = useState(false);
  const [reduce, setReduce] = useState(false);
  useEffect(() => {
    AccessibilityInfo.isReduceMotionEnabled().then(setReduce).catch(() => {});
    const sub = AccessibilityInfo.addEventListener("reduceMotionChanged", setReduce);
    return () => sub.remove();
  }, []);

  const routes = state.routes.filter((r) => shown.includes(r.name));
  const mid = Math.ceil(routes.length / 2);

  const renderTab = (route: (typeof routes)[number]) => {
    const focused = state.routes[state.index]?.key === route.key;
    const { label, icon: Icon } = TABS[route.name]!;
    const count = counts[route.name] ?? 0;
    return (
      <Pressable
        key={route.key}
        onPress={() => {
          if (!focused) haptic.select();
          navigateToTab(route.key);
        }}
        accessibilityRole="tab"
        accessibilityState={{ selected: focused }}
        accessibilityLabel={count > 0 ? `${label}, ${count} waiting` : label}
        style={({ pressed }) => ({ height: 56, minWidth: TOUCH, flex: 1, alignItems: "center", justifyContent: "center", gap: 2, borderRadius: radius["2xl"], opacity: pressed ? 0.7 : 1 })}
      >
        <Tint on={focused} reduce={reduce} />
        <Icon size={22} color={focused ? c.primary : c.mutedForeground} />
        <Text v="caption" bold={focused} style={{ fontSize: 11, lineHeight: 14, fontWeight: focused ? "600" : "500", color: focused ? c.primary : c.mutedForeground }}>
          {label}
        </Text>
        <Badge count={count} />
      </Pressable>
    );
  };

  return (
    <View pointerEvents="box-none" style={{ position: "absolute", left: 12, right: 12, bottom: Math.max(insets.bottom, 12) }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, borderRadius: 30, borderWidth: 1, borderColor: c.border, backgroundColor: c.card, padding: 8, shadowColor: "#000", shadowOpacity: 0.15, shadowRadius: 12, shadowOffset: { width: 0, height: 4 }, elevation: 12 }}>
        {routes.slice(0, mid).map(renderTab)}
        {canAdd && (
          <Pressable
            onPress={() => {
              haptic.tap();
              setOpen(true);
            }}
            accessibilityRole="button"
            accessibilityLabel="Quick actions"
            style={({ pressed }) => ({ marginHorizontal: 4, width: 56, height: 56, alignItems: "center", justifyContent: "center", borderRadius: 28, backgroundColor: c.primary, opacity: pressed ? 0.8 : 1 })}
          >
            <Plus size={26} color={c.primaryForeground} />
          </Pressable>
        )}
        {routes.slice(mid).map(renderTab)}
      </View>
      <QuickActionsSheet visible={open} onClose={() => setOpen(false)} />
    </View>
  );
}

export default function TabsLayout() {
  const { abilities, hasGis } = useSession();
  const { kinds } = useJobs();
  const { pending } = useSync();
  const { branches } = useReview();

  // Something to add: network records (GIS and edit rights) or a reported problem (raising a job).
  const canAdd = (hasGis && abilities.edit) || (abilities.seeJobs && abilities.act && kinds.some((k) => k.canRaise));
  const counts = { index: pending, review: branches.length };
  const shown = ["index", ...(hasGis ? ["map", "assets"] : []), ...(hasGis && abilities.post ? ["review"] : []), "profile"];

  return (
    <Tabs tabBar={(props) => <TabBar {...props} canAdd={canAdd} counts={counts} shown={shown} />} screenOptions={{ headerShown: false }}>
      <Tabs.Screen name="index" options={{ title: "Home" }} />
      <Tabs.Screen name="map" options={{ title: "Map", href: hasGis ? undefined : null }} />
      <Tabs.Screen name="assets" options={{ title: "Assets", href: hasGis ? undefined : null }} />
      <Tabs.Screen name="review" options={{ title: "Review", href: hasGis && abilities.post ? undefined : null }} />
      <Tabs.Screen name="profile" options={{ title: "Profile" }} />
    </Tabs>
  );
}
