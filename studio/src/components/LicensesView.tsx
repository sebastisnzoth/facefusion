import { AlertTriangle, CheckCircle2, ShieldAlert } from 'lucide-react';
import { FULL_LICENSE_AUDIT } from '../data/catalog';

export function LicensesView() {
  return (
    <div className="mx-auto max-w-[1200px] space-y-5">
      <div className="rounded-2xl border border-white/[0.08] bg-[#0F1117] p-6">
        <p className="font-mono-tabular text-[10px] font-semibold uppercase tracking-[0.16em] text-[#E5A93C]">
          Auditoría verificada en código fuente · FaceFusion 3.9.2
        </p>
        <h1 className="font-display mt-1 text-xl font-bold text-[#F3F4F6] sm:text-2xl">
          Verificación de licencias de modelos y dependencias
        </h1>
        <p className="mt-2 max-w-3xl text-sm leading-relaxed text-[#9CA3AF]">
          Cada licencia fue verificada directamente contra los metadatos <code className="rounded bg-white/[0.06] px-1 py-0.5 text-xs text-[#E5E7EB]">__metadata__</code> de{' '}
          <code className="rounded bg-white/[0.06] px-1 py-0.5 text-xs text-[#E5E7EB]">sebastisnzoth/facefusion</code> y los repositorios upstream oficiales (<code className="rounded bg-white/[0.06] px-1 py-0.5 text-xs text-[#E5E7EB]">ai-forever/ghost</code> y <code className="rounded bg-white/[0.06] px-1 py-0.5 text-xs text-[#E5E7EB]">tanshuai0219/EDTalk</code>).
        </p>

        <div className="mt-4 grid grid-cols-1 gap-3 md:grid-cols-2">
          <div className="flex items-start gap-2.5 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] p-3.5 text-xs leading-relaxed text-emerald-100">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" />
            <div>
              <strong className="font-semibold text-emerald-200">
                Selección por defecto optimizada:
              </strong>{' '}
              El estudio selecciona automáticamente <strong>ghost_2_256</strong> (Apache-2.0*),{' '}
              <strong>edtalk_256</strong> (Apache-2.0), <strong>yunet</strong> (MIT),{' '}
              <strong>2dfan4</strong> (MIT), <strong>bisenet_resnet_34</strong> (MIT) y{' '}
              <strong>uvr_mdxnet</strong> (MIT), evitando los defaults no comerciales de FaceFusion
              (hyperswap, wav2lip_gan, retinaface y kim_vocal_2).
            </div>
          </div>

          <div className="flex items-start gap-2.5 rounded-xl border border-red-500/30 bg-red-500/[0.07] p-3.5 text-xs leading-relaxed text-red-100">
            <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
            <div>
              <strong className="font-semibold text-red-200">
                Hallazgo crítico para uso comercial:
              </strong>{' '}
              Sin modificar el núcleo de FaceFusion, el módulo común{' '}
              <strong>face_recognizer (arcface, InsightFace)</strong> es obligatorio y tiene licencia{' '}
              <strong>Non-Commercial</strong>. Además, en <code>ai-forever/ghost</code> (issue #88) se
              reportó código <code>CC BY-NC-SA 4.0</code> y pesos <code>backbone.pth</code> en
              entrenamiento. Apto para pruebas/uso personal no comercial; para explotación comercial
              se requiere licencia de InsightFace o revisión legal formal.
            </div>
          </div>
        </div>
      </div>

      <div className="overflow-hidden rounded-2xl border border-white/[0.08] bg-[#0F1117]">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[760px] border-collapse text-left text-xs">
            <thead>
              <tr className="border-b border-white/[0.08] bg-[#0B0D13] font-mono-tabular text-[10px] uppercase tracking-wider text-[#9CA3AF]">
                <th className="px-4 py-3">Componente / Modelo</th>
                <th className="px-4 py-3">Módulo</th>
                <th className="px-4 py-3">Autor / Vendor</th>
                <th className="px-4 py-3">Licencia</th>
                <th className="px-4 py-3">Función</th>
                <th className="px-4 py-3">Observaciones verificadas</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-white/[0.06]">
              {FULL_LICENSE_AUDIT.map((row) => (
                <tr key={row.component} className="hover:bg-white/[0.02]">
                  <td className="px-4 py-3 font-mono-tabular font-semibold text-[#F3F4F6]">
                    {row.component}
                  </td>
                  <td className="px-4 py-3 text-[#9CA3AF]">{row.module}</td>
                  <td className="px-4 py-3 text-[#D1D5DB]">{row.vendor}</td>
                  <td className="px-4 py-3">
                    <span
                      className={`inline-block rounded border px-2 py-0.5 font-mono-tabular text-[10px] font-semibold ${
                        row.tier === 'permissive'
                          ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                          : row.tier === 'research'
                            ? 'border-sky-500/35 bg-sky-500/10 text-sky-300'
                            : row.tier === 'copyleft'
                              ? 'border-amber-500/35 bg-amber-500/10 text-amber-300'
                              : 'border-red-500/35 bg-red-500/10 text-red-300'
                      }`}
                    >
                      {row.license}
                    </span>
                  </td>
                  <td className="px-4 py-3 text-[#D1D5DB]">{row.usedBy}</td>
                  <td className="px-4 py-3 leading-relaxed text-[#9CA3AF]">{row.notes}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="flex items-start gap-2.5 rounded-xl border border-[#E5A93C]/25 bg-[#0F1117] p-4 text-xs text-[#9CA3AF]">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#E5A93C]" />
        <p className="leading-relaxed">
          Esta tabla es una auditoría técnica basada en el código fuente y repositorios públicos de los modelos. No constituye asesoramiento legal formal. Antes de publicar comercialmente videoclips monetizados, validá también el consentimiento escrito de imagen y voz de todos los artistas y actores participantes.
        </p>
      </div>
    </div>
  );
}
