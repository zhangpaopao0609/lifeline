import type { PickerVisibility } from '../lib/mode-model-picker';
import type { CursorState, IdeKind, ModeInfo, PermissionModeId } from '../net/protocol';
import { CaretDown, Check } from '@phosphor-icons/react';
import { useEffect, useRef, useState } from 'react';
import { pickerVisibility } from '../lib/mode-model-picker';
import { isPermissionModeId } from '../net/protocol';
import { sendCommandAwaitResult } from '../net/socket';
import { useIdesStore } from '../store/ides';
import { useMachinesStore } from '../store/machines';
import { useUiStore } from '../store/ui';
import { FloatLayer } from './FloatLayer';

interface ModelOption {
  id: string;
  label: string;
  selected?: boolean;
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
  onSubmit: (id: PermissionModeId, label: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [confirmFullAccess, setConfirmFullAccess] = useState(false);

  const pickPermission = (id: string, label: string) => {
    if (permissionPending
      || !isPermissionModeId(id)
      || id === permission.available.find(item => item.label === permission.current)?.id) {
      setOpen(false);
      setConfirmFullAccess(false);
      return;
    }
    if (id === 'full-access' && !confirmFullAccess) {
      setConfirmFullAccess(true);
      return;
    }
    setOpen(false);
    setConfirmFullAccess(false);
    onSubmit(id, label);
  };

  return (
    <FloatLayer
      open={open}
      onOpenChange={(o) => {
        if (o)
          onWillOpen();
        setOpen(o);
        setConfirmFullAccess(false);
      }}
      label="Permission"
      trigger={(
        <button type="button" disabled={permissionPending} className={`pill ${permission.current === 'Full Access' ? 'pill-danger' : ''}`}>
          <span className="overflow-hidden text-ellipsis whitespace-nowrap">{permission.current}</span>
          <CaretDown size={12} className="shrink-0" />
        </button>
      )}
    >
      {confirmFullAccess
        ? (
            <div className="flex min-w-[250px] flex-col gap-3 p-3">
              <div className="text-[length:var(--text-chrome)] text-[var(--text-secondary)]">
                Full Access 将跳过工具执行审批，允许 CodeBuddy 自动运行命令和修改文件。
              </div>
              <div className="flex justify-end gap-2">
                <button type="button" className="btn btn-outline !px-2.5 !py-1" onClick={() => setConfirmFullAccess(false)}>取消</button>
                <button type="button" className="btn btn-danger !px-2.5 !py-1" onClick={() => pickPermission('full-access', 'Full Access')}>确认开启</button>
              </div>
            </div>
          )
        : permission.available.map(item => (
            <button
              key={item.id}
              type="button"
              onClick={() => pickPermission(item.id, item.label)}
              className={`menu-item ${item.id === 'full-access' ? 'menu-item-danger' : ''}`}
            >
              <span className="flex-1">{item.label}</span>
              {item.label === permission.current && <Check size={14} color="var(--accent)" />}
            </button>
          ))}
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
  onSubmitPermission: (id: PermissionModeId, label: string) => void;
  applyStatePatch: ReturnType<typeof useIdesStore.getState>['applyStatePatch'];
  pushToast: ReturnType<typeof useUiStore.getState>['pushToast'];
}) {
  const [open, setOpen] = useState<null | 'mode' | 'model'>(null);
  const [modelOptions, setModelOptions] = useState<ModelOption[] | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const { mode, permission, model } = state;

  const loadModelOptions = (force = false) => {
    if (loading)
      return;
    if (!force && modelOptions !== null && modelOptions.length > 0)
      return;
    setLoading(true);
    setModelError(null);
    void sendCommandAwaitResult('command:get_model_options', { ide: selectedIde })
      .then((r) => {
        const data = r.data as { options?: ModelOption[] } | undefined;
        if (r.ok && Array.isArray(data?.options) && data.options.length > 0) {
          setModelOptions(data.options);
          return;
        }
        setModelOptions(null);
        setModelError(r.error || '模型列表为空');
      })
      .catch((err: unknown) => {
        setModelOptions(null);
        setModelError(err instanceof Error ? err.message : '模型列表加载超时');
      })
      .finally(() => setLoading(false));
  };

  const openModelPicker = () => {
    setOpen('model');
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
          {!loading && modelOptions?.map(opt => (
            <button key={opt.id} type="button" onClick={() => pickModel(opt)} className="menu-item">
              <span className="flex-1">{opt.label}</span>
              {(opt.id === model.currentId || opt.selected) && <Check size={14} color="var(--accent)" />}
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
  const pushToast = useUiStore(s => s.pushToast);

  const targetKey = `${selectedAgentId ?? ''}:${selectedIde}`;
  const currentTargetRef = useRef(targetKey);
  const pendingPermissionsRef = useRef<Set<string>>(new Set());
  const [pendingPermissions, setPendingPermissions] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    currentTargetRef.current = targetKey;
  }, [targetKey]);

  const state = ides[selectedIde];
  if (!state)
    return null;
  const visibility = pickerVisibility(selectedIde, state);
  if (!visibility.showMode && !visibility.showPermission && !visibility.showModel)
    return null;

  const submitPermission = (id: PermissionModeId, label: string) => {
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
