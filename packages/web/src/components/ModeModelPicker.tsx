import type { PickerVisibility } from '../lib/mode-model-picker';
import type {
  CursorState,
  IdeKind,
  ModeInfo,
  ModelOption,
  ModelOptionsData,
  ModeOption,
  PermissionCommandId,
} from '../net/protocol';
import { CaretDown, CaretRight, Check } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import {
  activeModelOptionInGroup,
  currentPermissionOption,
  dangerPermissionWarning,
  isCurrentPermissionDanger,
  isDangerPermissionOption,
  isFromSettingsOption,
  isModelOptionSelected,
  MODEL_OPTIONS_CACHE_TTL_MS,
  normalizeModelOptionsData,
  pickerVisibility,
  resolvePermissionClick,
  shouldShowUseGlobalSettings,
  shouldUseGroupedModelMenu,
} from '../lib/mode-model-picker';
import { isReadOnlyIde } from '../lib/session-source';
import { PERMISSION_INHERIT } from '../net/protocol';
import { sendCommandAwaitResult } from '../net/socket';
import { useIdesStore } from '../store/ides';
import { useMachinesStore } from '../store/machines';
import { useUiStore } from '../store/ui';
import { FloatLayer } from './FloatLayer';

interface CachedModelData {
  data: ModelOptionsData;
  fetchedAt: number;
}

function PermissionPicker({
  permission,
  permissionPending,
  onWillOpen,
  onSubmit,
}: {
  permission: ModeInfo;
  permissionPending: boolean;
  onWillOpen: () => void;
  onSubmit: (id: PermissionCommandId, label: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [pendingDanger, setPendingDanger] = useState<ModeOption | null>(null);

  const currentOpt = currentPermissionOption(permission);
  const dangerActive = isCurrentPermissionDanger(permission);

  const pickPermission = (id: string) => {
    if (permissionPending) {
      setOpen(false);
      setPendingDanger(null);
      return;
    }
    const resolution = resolvePermissionClick(permission, id);
    if (resolution.kind === 'noop') {
      setOpen(false);
      setPendingDanger(null);
      return;
    }
    if (resolution.kind === 'confirm') {
      setPendingDanger(resolution.option);
      return;
    }
    setOpen(false);
    setPendingDanger(null);
    onSubmit(resolution.id, resolution.label);
  };

  const confirmDanger = () => {
    if (permissionPending || !pendingDanger) {
      setOpen(false);
      setPendingDanger(null);
      return;
    }
    const confirmed = pendingDanger;
    setOpen(false);
    setPendingDanger(null);
    onSubmit(confirmed.id as PermissionCommandId, confirmed.label);
  };

  return (
    <FloatLayer
      open={open}
      onOpenChange={(o) => {
        if (o)
          onWillOpen();
        setOpen(o);
        setPendingDanger(null);
      }}
      label="Permission"
      contentClassName="min-w-[260px]"
      trigger={(
        <button type="button" disabled={permissionPending} className={`pill ${dangerActive ? 'pill-danger' : ''}`}>
          <span className="overflow-hidden text-ellipsis whitespace-nowrap">{permission.current}</span>
          <CaretDown size={12} className="shrink-0" />
        </button>
      )}
    >
      {pendingDanger
        ? (
            <div className="flex min-w-[250px] flex-col gap-3 p-3">
              <div className="text-[length:var(--text-body)] font-medium text-[var(--text-primary)]">
                {pendingDanger.label}
              </div>
              <div className="text-[length:var(--text-chrome)] text-[var(--text-secondary)]">
                {dangerPermissionWarning(pendingDanger)}
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" className="btn btn-outline !px-2.5 !py-1" onClick={() => setPendingDanger(null)}>取消</button>
                <button type="button" className="btn btn-danger !px-2.5 !py-1" onClick={confirmDanger}>确认开启</button>
              </div>
            </div>
          )
        : (
            <>
              {permission.available.map((item) => {
                const isSelected = currentOpt ? currentOpt.id === item.id : item.label === permission.current;
                const isDanger = isDangerPermissionOption(item);
                const fromSettings = isFromSettingsOption(permission, item.id);
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => pickPermission(item.id)}
                    className={`menu-item ${isDanger ? 'menu-item-danger' : ''}`}
                  >
                    <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <span className="flex items-center gap-1.5">
                        <span className="truncate">{item.label}</span>
                        {fromSettings && (
                          <span className="shrink-0 rounded-[var(--radius-sm)] bg-[var(--bg-3)] px-1.5 py-0.5 text-[10px] leading-none text-[var(--text-weak)]">
                            From settings
                          </span>
                        )}
                      </span>
                      {item.description && (
                        <span className="text-[11px] leading-snug text-[var(--text-weak)]">
                          {item.description}
                        </span>
                      )}
                    </span>
                    {isSelected && <Check size={14} color="var(--accent)" className="shrink-0" />}
                  </button>
                );
              })}
              {shouldShowUseGlobalSettings(permission) && (
                <>
                  <div className="my-1 border-t border-[var(--hairline)]" />
                  <button
                    type="button"
                    onClick={() => pickPermission(PERMISSION_INHERIT)}
                    className="menu-item"
                  >
                    <span className="flex-1 text-[var(--text-secondary)]">Use Global Settings</span>
                  </button>
                </>
              )}
            </>
          )}
    </FloatLayer>
  );
}

function ModeModelPickerInner({
  state,
  selectedIde,
  visibility,
  permissionPending,
  onSubmitPermission,
  applyStatePatch,
  pushToast,
}: {
  state: CursorState;
  selectedIde: IdeKind;
  visibility: PickerVisibility;
  permissionPending: boolean;
  onSubmitPermission: (id: PermissionCommandId, label: string) => void;
  applyStatePatch: ReturnType<typeof useIdesStore.getState>['applyStatePatch'];
  pushToast: ReturnType<typeof useUiStore.getState>['pushToast'];
}) {
  const [open, setOpen] = useState<null | 'mode' | 'model'>(null);
  const [modelCache, setModelCache] = useState<CachedModelData | null>(null);
  const [expandedGroupId, setExpandedGroupId] = useState<string | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const { mode, permission, model } = state;
  const modelData = modelCache?.data ?? null;
  const grouped = shouldUseGroupedModelMenu(modelData);

  const loadModelOptions = (force = false) => {
    if (loading)
      return;
    if (!force && modelCache !== null && Date.now() - modelCache.fetchedAt < MODEL_OPTIONS_CACHE_TTL_MS)
      return;
    setLoading(true);
    setModelError(null);
    void sendCommandAwaitResult('command:get_model_options', { ide: selectedIde })
      .then((r) => {
        const normalized = r.ok ? normalizeModelOptionsData(r.data) : null;
        if (normalized !== null) {
          setModelCache({ data: normalized, fetchedAt: Date.now() });
          if (normalized.groups && normalized.groups.length > 1) {
            const activeGroup = normalized.groups.find(g => Boolean(activeModelOptionInGroup(g, model.currentId)));
            setExpandedGroupId(prev => prev ?? activeGroup?.id ?? null);
          }
          return;
        }
        setModelCache(null);
        setModelError(r.error || '模型列表为空');
      })
      .catch((err: unknown) => {
        setModelCache(null);
        setModelError(err instanceof Error ? err.message : '模型列表加载超时');
      })
      .finally(() => setLoading(false));
  };

  const openModelPicker = () => {
    setOpen('model');
    if (modelData?.groups && modelData.groups.length > 1) {
      const activeGroup = modelData.groups.find(g => Boolean(activeModelOptionInGroup(g, model.currentId)));
      setExpandedGroupId(activeGroup?.id ?? null);
    }
    loadModelOptions();
  };

  const pickMode = (id: string, label: string) => {
    setOpen(null);
    if (id === mode.available.find(m => m.label === mode.current)?.id)
      return;
    const prev = mode.current;
    applyStatePatch({ ide: selectedIde, patch: { mode: { ...mode, current: label } } });
    void sendCommandAwaitResult('command:set_mode', { ide: selectedIde, modeId: id })
      .then((r) => {
        if (r.ok) {
          pushToast(`Mode: ${label}`);
        }
        else {
          applyStatePatch({ ide: selectedIde, patch: { mode: { ...mode, current: prev } } });
          pushToast(r.error || '设置失败', 'error');
        }
      })
      .catch(() => {
        applyStatePatch({ ide: selectedIde, patch: { mode: { ...mode, current: prev } } });
        pushToast('设置超时', 'error');
      });
  };

  const pickModel = (opt: ModelOption) => {
    setOpen(null);
    if (opt.id === model.currentId)
      return;
    const prev = { ...model };
    applyStatePatch({ ide: selectedIde, patch: { model: { current: opt.label, currentId: opt.id } } });
    void sendCommandAwaitResult('command:set_model', { ide: selectedIde, modelId: opt.id })
      .then((r) => {
        if (r.ok) {
          pushToast(`Model: ${opt.label}`);
        }
        else {
          applyStatePatch({ ide: selectedIde, patch: { model: prev } });
          pushToast(r.error || '设置失败', 'error');
        }
      })
      .catch(() => {
        applyStatePatch({ ide: selectedIde, patch: { model: prev } });
        pushToast('设置超时', 'error');
      });
  };

  return (
    <>
      {visibility.showMode && (
        <FloatLayer
          open={open === 'mode'}
          onOpenChange={o => setOpen(o ? 'mode' : null)}
          label="Mode"
          trigger={(
            <button type="button" className="pill">
              <span className="overflow-hidden text-ellipsis whitespace-nowrap">{mode?.current || 'Agent'}</span>
              <CaretDown size={12} className="shrink-0" />
            </button>
          )}
        >
          {(mode?.available ?? []).map(m => (
            <button key={m.id} type="button" onClick={() => pickMode(m.id, m.label)} className="menu-item">
              <span className="flex-1">{m.label}</span>
              {m.label === mode.current && <Check size={14} color="var(--accent)" />}
            </button>
          ))}
          {(mode?.available?.length ?? 0) === 0 && <div className="p-2.5 text-[length:var(--text-chrome)] text-[var(--text-weak)]">无可用 mode</div>}
        </FloatLayer>
      )}

      {visibility.showPermission && permission && (
        <PermissionPicker
          permission={permission}
          permissionPending={permissionPending}
          onWillOpen={() => setOpen(null)}
          onSubmit={onSubmitPermission}
        />
      )}

      {visibility.showModel && (
        <FloatLayer
          open={open === 'model'}
          onOpenChange={o => (o ? openModelPicker() : setOpen(null))}
          label="Model"
          contentClassName={grouped ? 'min-w-[280px] max-h-[380px] overflow-y-auto' : undefined}
          trigger={(
            <button type="button" className="pill">
              <span className="overflow-hidden text-ellipsis whitespace-nowrap">{model?.current || 'Auto'}</span>
              <CaretDown size={12} className="shrink-0" />
            </button>
          )}
        >
          {loading && (
            <>
              {[0, 1, 2].map(i => (
                <div key={i} className="m-1 h-[34px] rounded-[var(--radius-md)] bg-[var(--bg-3)] opacity-50" />
              ))}
            </>
          )}
          {!loading && grouped && modelData?.groups?.map((group) => {
            const activeInGroup = activeModelOptionInGroup(group, model.currentId);
            if (group.options.length === 1) {
              const single = group.options[0];
              const isSelected = isModelOptionSelected(single, model.currentId);
              return (
                <button key={group.id} type="button" onClick={() => pickModel(single)} className="menu-item">
                  <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="flex items-center gap-1.5">
                      <span className="truncate">{single.label}</span>
                      {single.tag && (
                        <span className="shrink-0 rounded-[var(--radius-sm)] bg-[var(--bg-3)] px-1.5 py-0.5 text-[10px] leading-none text-[var(--text-weak)]">
                          {single.tag}
                        </span>
                      )}
                    </span>
                    {single.description && (
                      <span className="text-[11px] leading-snug text-[var(--text-weak)]">{single.description}</span>
                    )}
                  </span>
                  {isSelected && <Check size={14} color="var(--accent)" className="shrink-0" />}
                </button>
              );
            }

            const expanded = expandedGroupId === group.id;
            return (
              <div key={group.id}>
                <button
                  type="button"
                  onClick={() => setExpandedGroupId(expanded ? null : group.id)}
                  className="menu-item"
                  aria-expanded={expanded}
                >
                  <span className="min-w-0 flex-1 truncate">{group.label}</span>
                  {activeInGroup?.thinking && (
                    <span className="shrink-0 text-[11px] text-[var(--text-weak)]">{activeInGroup.thinking}</span>
                  )}
                  {activeInGroup && <Check size={13} color="var(--accent)" className="shrink-0" />}
                  {expanded
                    ? <CaretDown size={12} className="shrink-0 text-[var(--text-weak)]" />
                    : <CaretRight size={12} className="shrink-0 text-[var(--text-weak)]" />}
                </button>
                {expanded && (
                  <div className="mb-1 ml-2 border-l border-[var(--hairline)] pl-1.5">
                    {group.options.map((opt) => {
                      const isSelected = isModelOptionSelected(opt, model.currentId);
                      return (
                        <button key={opt.id} type="button" onClick={() => pickModel(opt)} className="menu-item">
                          <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                            <span className="flex items-center gap-1.5">
                              <span className="truncate">{opt.label}</span>
                              {opt.tag && (
                                <span className="shrink-0 rounded-[var(--radius-sm)] bg-[var(--bg-3)] px-1.5 py-0.5 text-[10px] leading-none text-[var(--text-weak)]">
                                  {opt.tag}
                                </span>
                              )}
                            </span>
                            {opt.description && (
                              <span className="text-[11px] leading-snug text-[var(--text-weak)]">
                                {opt.description}
                              </span>
                            )}
                          </span>
                          {isSelected && <Check size={14} color="var(--accent)" className="shrink-0" />}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
          {!loading && !grouped && modelData?.options.map(opt => (
            <button key={opt.id} type="button" onClick={() => pickModel(opt)} className="menu-item">
              <span className="flex-1">{opt.label}</span>
              {isModelOptionSelected(opt, model.currentId) && <Check size={14} color="var(--accent)" />}
            </button>
          ))}
          {!loading && modelError && (
            <div className="flex flex-col gap-2 p-2.5">
              <span className="text-[length:var(--text-chrome)] text-[var(--text-weak)]">模型列表加载失败</span>
              <span className="mono break-all text-[11px] text-[var(--text-weak)]">{modelError}</span>
              <button type="button" onClick={() => loadModelOptions(true)} className="menu-item justify-center border border-[var(--hairline-strong)]">
                重试
              </button>
            </div>
          )}
        </FloatLayer>
      )}
    </>
  );
}

export function ModeModelPicker() {
  const ides = useIdesStore(s => s.ides);
  const selectedIde = useIdesStore(s => s.selectedIde);
  const applyStatePatch = useIdesStore(s => s.applyStatePatch);
  const selectedAgentId = useMachinesStore(s => s.selectedAgentId);
  const readOnlySlot = useMachinesStore(
    s => isReadOnlyIde(s.machines.find(m => m.agentId === s.selectedAgentId), selectedIde),
  );
  const pushToast = useUiStore(s => s.pushToast);

  const targetKey = `${selectedAgentId ?? ''}:${selectedIde}`;
  const currentTargetRef = useRef(targetKey);
  const pendingPermissionsRef = useRef<Set<string>>(new Set());
  const [pendingPermissions, setPendingPermissions] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    currentTargetRef.current = targetKey;
  }, [targetKey]);

  const state = ides[selectedIde];
  if (!state || readOnlySlot)
    return null;
  const visibility = pickerVisibility(selectedIde, state, readOnlySlot);
  if (!visibility.showMode && !visibility.showPermission && !visibility.showModel)
    return null;

  const submitPermission = (id: PermissionCommandId, label: string) => {
    if (pendingPermissionsRef.current.has(targetKey))
      return;
    pendingPermissionsRef.current.add(targetKey);
    setPendingPermissions(new Set(pendingPermissionsRef.current));
    const requestKey = targetKey;
    void sendCommandAwaitResult('command:set_permission_mode', { ide: selectedIde, permissionId: id })
      .then((r) => {
        if (currentTargetRef.current !== requestKey)
          return;
        if (r.ok)
          pushToast(`Permission: ${label}`);
        else
          pushToast(r.error || '设置失败', 'error');
      })
      .catch(() => {
        if (currentTargetRef.current !== requestKey)
          return;
        pushToast('设置超时，状态将以 IDE 同步为准', 'error');
      })
      .finally(() => {
        pendingPermissionsRef.current.delete(requestKey);
        setPendingPermissions(new Set(pendingPermissionsRef.current));
      });
  };

  return (
    <ModeModelPickerInner
      key={targetKey}
      state={state}
      selectedIde={selectedIde}
      visibility={visibility}
      permissionPending={pendingPermissions.has(targetKey)}
      onSubmitPermission={submitPermission}
      applyStatePatch={applyStatePatch}
      pushToast={pushToast}
    />
  );
}
