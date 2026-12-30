import { useAtomValue } from "@effect/atom-react";
import { deriveLeadRowSubtitle } from "@t3tools/client-runtime/state/lead-presentation";
import { projectOrchestratorTitle } from "@t3tools/client-runtime/state/project-orchestration";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { projectOrchestratorThreadId } from "@t3tools/contracts/environment";
import { useNavigation, type StackNavigationProp } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";
import { useState } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { selectSplitDetail, useSplitRole } from "../../navigation/splitView.ts";
import type { DetailRoutes } from "../../routes.ts";
import { openProjectOrchestrator } from "../../state/projectOrchestrator.ts";
import { leadWorkersAtom } from "../../state/threads.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { themeRowStyles } from "./ThreadListRow.tsx";

const SIDEBAR_ROW_LAYOUT = { marginLeft: 8, marginRight: 8 } as const;
const DIVIDER_LAYOUT = { height: 1, marginLeft: 20 } as const;
const SPINNER_LAYOUT = { width: 20, height: 20 } as const;

/**
 * apps/mobile's ProjectOrchestratorRows, one row: a machine's Orchestrator conversation, above
 * the pins and every other row of the thread list.
 */
export function ProjectOrchestratorRow(props: {
  readonly environmentId: EnvironmentId;
  /** Only rows from several environments name theirs. */
  readonly environmentLabel: string | null;
  readonly selected: boolean;
  readonly sidebarPane: boolean;
}) {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const splitRole = useSplitRole();
  const [opening, setOpening] = useState(false);
  const { environmentId, environmentLabel, selected, sidebarPane } = props;
  const rowStyles = themeRowStyles(theme);
  const tone = sidebarPane
    ? selected
      ? rowStyles.sidebarSelectedTone
      : rowStyles.sidebarTone
    : rowStyles.screenTone;
  const background = sidebarPane
    ? selected
      ? rowStyles.sidebarSelectedBg
      : rowStyles.sidebarBg
    : selected
      ? rowStyles.selectedBg
      : rowStyles.screenBg;
  const title = m(projectOrchestratorTitle);
  const leadWorkers = useAtomValue(
    leadWorkersAtom({ environmentId, threadId: projectOrchestratorThreadId(environmentId) }),
  );
  const leadSubtitle = deriveLeadRowSubtitle(leadWorkers, m);
  const open = () => {
    setOpening(true);
    void openProjectOrchestrator(environmentId, (threadId) =>
      selectSplitDetail<DetailRoutes, "Thread">(navigation, splitRole, "Thread", {
        environmentId,
        threadId,
        title,
        subtitle: "",
      }),
    ).finally(() => setOpening(false));
  };
  return (
    <View {...(sidebarPane ? { layout: SIDEBAR_ROW_LAYOUT } : {})}>
      <Pressable
        onPress={open}
        disabled={opening}
        accessibilityTitle={environmentLabel === null ? title : `${title}, ${environmentLabel}`}
        style={background}
      >
        <View
          layout={{
            flexDirection: "row",
            alignItems: "center",
            gap: 12,
            minHeight: 36,
            paddingLeft: sidebarPane ? 12 : 20,
            paddingRight: sidebarPane ? 12 : 20,
            paddingTop: 10,
            paddingBottom: 10,
          }}
        >
          <Icon name="arrow.triangle.branch" size={18} color={tone.muted} />
          <View layout={{ flex: 1 }}>
            <Text
              fontSize={16}
              fontWeight="medium"
              color={tone.foreground}
              numberOfLines={1}
              iosRenderer="label"
            >
              {title}
            </Text>
            {environmentLabel === null ? null : (
              <Text
                fontSize={13}
                color={tone.muted}
                numberOfLines={1}
                iosRenderer="label"
                layout={{ marginTop: 2 }}
              >
                {environmentLabel}
              </Text>
            )}
            {leadSubtitle === null ? null : (
              <Text
                fontSize={12}
                fontWeight={leadWorkers.needsUserCount > 0 && !selected ? "medium" : undefined}
                color={leadWorkers.needsUserCount > 0 && !selected ? theme.primary : tone.muted}
                numberOfLines={1}
                iosRenderer="label"
                layout={{ marginTop: 2 }}
              >
                {leadSubtitle}
              </Text>
            )}
          </View>
          {opening ? <ActivityIndicator layout={SPINNER_LAYOUT} /> : null}
        </View>
        {sidebarPane ? null : <View layout={DIVIDER_LAYOUT} style={rowStyles.dividerBg} />}
      </Pressable>
    </View>
  );
}
