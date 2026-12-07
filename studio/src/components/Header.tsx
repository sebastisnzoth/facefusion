import {
  Activity,
  Cpu,
  Film,
  RefreshCw,
  Scale,
  ShieldCheck,
} from 'lucide-react';
import type { HealthResponse, StudioTab } from '../types/studio';

interface HeaderProps {
  activeTab: StudioTab;
  onTabChange: (tab: StudioTab) => void;
  health: HealthResponse | null;
  healthLoading: boolean;
  onRefreshHealth: () => void;
}

export function Header({
  activeTab,
  onTabChange,
  health,
  healthLoading,
  onRefreshHealth,
}: HeaderProps) {
  const statusInfo = getEngineBadge(health, healthLoading);

  return (
    <header className="sticky top-0 z-40 border-b border-white/[0.08] bg-[#08090C]/90 backdrop-blur-xl">
      <div className="mx-auto flex h-16 max-w-[1600px] items-center justify-between gap-3 px-4 sm:px-6">
        {/* Brand */}
        <button
          type="button"
          onClick={() => onTabChange('studio')}
          className="group flex min-w-0 items-center gap-3 text-left focus:outline-none"
        >
          <div className="relative flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[#E5A93C]/40 bg-[#0F1117] shadow-[0_0_24px_-6px_rgba(229,169,60,0.45)] transition-colors group-hover:border-[#E5A93C]/70">
            <svg viewBox="0 0 32 32" className="h-5 w-5" fill="none" aria-hidden="true">
              <path
                d="M7 7H15.5C21.299 7 26 11.0294 26 16C26 20.9706 21.299 25 15.5 25H7V7Z"
                stroke="#F3F4F6"
                strokeWidth="2.6"
                strokeLinejoin="round"
              />
              <circle cx="15.5" cy="16" r="3" fill="#E5A93C" />
            </svg>
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <span className="font-display truncate text-sm font-bold tracking-[0.14em] text-[#F3F4F6] sm:text-base">
                DILLINGHER
              </span>
              <span className="hidden rounded border border-[#E5A93C]/30 bg-[#E5A93C]/10 px-1.5 py-0.5 font-mono-tabular text-[10px] font-medium tracking-[0.12em] text-[#E5A93C] sm:inline-block">
                AI VIDEO STUDIO
              </span>
            </div>
            <p className="truncate text-[11px] text-[#6B7280] sm:hidden">
              AI VIDEO STUDIO
            </p>
            <p className="hidden truncate text-[11px] text-[#6B7280] md:block">
              Postproducción musical · FaceFusion 3.9 · USD 0
            </p>
          </div>
        </button>

        {/* Primary Navigation */}
        <nav
          aria-label="Secciones del estudio"
          className="hidden items-center gap-1 rounded-lg border border-white/[0.07] bg-[#0D1016] p-1 lg:flex"
        >
          <NavButton
            active={activeTab === 'studio'}
            onClick={() => onTabChange('studio')}
            icon={<Film className="h-3.5 w-3.5" />}
            label="Estudio"
          />
          <NavButton
            active={activeTab === 'licenses'}
            onClick={() => onTabChange('licenses')}
            icon={<Scale className="h-3.5 w-3.5" />}
            label="Licencias"
          />
          <NavButton
            active={activeTab === 'architecture'}
            onClick={() => onTabChange('architecture')}
            icon={<Cpu className="h-3.5 w-3.5" />}
            label="Motor y Deploy"
          />
        </nav>

        {/* Real Engine Health Pill */}
        <div className="flex shrink-0 items-center gap-2">
          <span
            title="Controles de seguridad de FaceFusion (content_analyser) intactos"
            className="hidden items-center gap-1.5 rounded-md border border-white/[0.07] bg-[#0F1117] px-2.5 py-1.5 text-[11px] text-[#9CA3AF] xl:inline-flex"
          >
            <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
            Seguridad activa
          </span>

          <button
            type="button"
            onClick={onRefreshHealth}
            title={statusInfo.title ?? 'Consultar estado real del motor (/api/health)'}
            className={`inline-flex items-center gap-2 rounded-full border px-3 py-1.5 text-xs font-medium transition-colors ${statusInfo.classes}`}
          >
            <span className={`h-2 w-2 rounded-full ${statusInfo.dot}`} />
            <span className="max-w-[140px] truncate sm:max-w-none">{statusInfo.label}</span>
            <RefreshCw
              className={`h-3 w-3 opacity-70 ${healthLoading ? 'animate-spin' : ''}`}
            />
          </button>
        </div>
      </div>

      {/* Mobile / Tablet Navigation Bar */}
      <div className="border-t border-white/[0.06] bg-[#0A0C10] px-4 py-1.5 lg:hidden">
        <div className="mx-auto flex max-w-[1600px] items-center justify-between gap-1">
          <MobileNavButton
            active={activeTab === 'studio'}
            onClick={() => onTabChange('studio')}
            icon={<Film className="h-3.5 w-3.5" />}
            label="Estudio"
          />
          <MobileNavButton
            active={activeTab === 'licenses'}
            onClick={() => onTabChange('licenses')}
            icon={<Scale className="h-3.5 w-3.5" />}
            label="Licencias"
          />
          <MobileNavButton
            active={activeTab === 'architecture'}
            onClick={() => onTabChange('architecture')}
            icon={<Activity className="h-3.5 w-3.5" />}
            label="Motor"
          />
        </div>
      </div>
    </header>
  );
}

function NavButton({
  active,
  onClick,
  icon,
  label,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs font-medium transition-all ${
        active
          ? 'bg-white/[0.09] text-[#F3F4F6] shadow-sm'
          : 'text-[#9CA3AF] hover:bg-white/[0.04] hover:text-[#F3F4F6]'
      }`}
    >
      {icon}
      {label}
    </button>
  );
}

function MobileNavButton({
  active,
  onClick,
  icon,
  label,
}: {
  active: boolean;
  onClick: () => void;
  icon: React.ReactNode;
  label: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex flex-1 items-center justify-center gap-1.5 rounded-md py-1.5 text-xs font-medium transition-colors ${
        active
          ? 'bg-white/[0.09] text-[#E5A93C]'
          : 'text-[#9CA3AF] hover:text-[#F3F4F6]'
      }`}
    >
      {icon}
      {label}
    </button>
  );
}

function getEngineBadge(
  health: HealthResponse | null,
  loading: boolean,
): { label: string; dot: string; classes: string; title?: string } {
  if (!health && loading) {
    return {
      label: 'Verificando motor...',
      dot: 'bg-[#9CA3AF] animate-pulse',
      classes: 'border-white/10 bg-[#0F1117] text-[#9CA3AF]',
    };
  }
  if (!health) {
    return {
      label: 'API sin respuesta',
      dot: 'bg-red-500',
      classes: 'border-red-500/30 bg-red-500/10 text-red-300',
    };
  }
  if (health.engineStatus === 'online' && health.workersOnline > 0) {
    return {
      label: `Motor activo (${health.workersOnline})`,
      dot: 'bg-emerald-400',
      classes: 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300',
    };
  }
  if (health.engineStatus === 'waiting_worker') {
    return {
      label: 'Esperando worker (0)',
      dot: 'bg-[#E5A93C]',
      classes: 'border-[#E5A93C]/35 bg-[#E5A93C]/10 text-[#F3C872]',
    };
  }
  if (health.engineStatus === 'offline') {
    return {
      label: 'Worker desconectado',
      dot: 'bg-red-500',
      classes: 'border-red-500/30 bg-red-500/10 text-red-300',
    };
  }
  if (health.engineStatus === 'error') {
    const issue = health.diagnostics?.issues?.[0];
    const label = issue
      ? `Backend: ${issue.code}`
      : health.mode === 'unconfigured'
        ? 'Backend sin configurar'
        : 'Error de backend';
    return {
      label,
      dot: 'bg-red-500',
      classes: 'border-red-500/30 bg-red-500/10 text-red-300',
      title: issue
        ? `${issue.message}${issue.missing?.length ? ` Faltan: ${issue.missing.join(', ')}.` : ''}`
        : undefined,
    };
  }
  return {
    label: 'Sin motor conectado',
    dot: 'bg-[#E5A93C]',
    classes: 'border-[#E5A93C]/30 bg-[#E5A93C]/10 text-[#E8C680]',
  };
}
