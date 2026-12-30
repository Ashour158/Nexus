'use client';

import { NavigationLocale } from '@/components/layout/navigation-locale';
import { useContext, useCallback, useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { notify } from '@/lib/toast';
import { useAuthStore } from '@/stores/auth.store';
import { PermissionDenied } from '@/components/ui/permission-denied';

/**
 * AI Models settings — lists the trained explainable-AI models and exposes an
 * admin "Retrain" control. Retrain is honest: when there isn't enough labelled
 * data the backend keeps its priors and returns a reason, which we surface
 * verbatim rather than pretending a model was produced.
 */

interface AiModel {
  id: string;
  kind: string;
  version: string | number;
  trainedAt?: string;
  sampleSize?: number;
  metrics?: Record<string, number | string | null>;
  isActive?: boolean;
  active?: boolean;
}

interface RetrainResult {
  kind: string;
  trained: boolean;
  activated?: boolean;
  keptPriors?: boolean;
  reason?: string;
  sampleSize?: number;
  minSampleSize?: number;
  metrics?: AiModel['metrics'];
}

const RETRAIN_KINDS = ['deal_win', 'lead_conversion'];

export default function AiModelsPage() {
  const canRead = useAuthStore(s => s.hasPermission('settings:read'));
  const tenant = useAuthStore(s => s.tenantId);
  const viewer = useAuthStore(s => s.userId);
  if (!canRead) return <PermissionDenied permission="settings:read" />;
  return <ModelList key={JSON.stringify([tenant, viewer])} />;
}

function Metrics({ values }: { values?: AiModel['metrics'] }) {
  const ar = useContext(NavigationLocale) === 'ar';
  if (ar && values) return <>
    <p>مساحة منحنى التدريب {typeof values.auc === 'number' ? values.auc.toFixed(3) : '—'}</p>
    {typeof values.holdout === 'number' && values.holdout > 0 ? <>
      <p>عينة الاختبار {values.holdout} · الدقة {values.holdoutAccuracy ?? '—'}</p>
      <p>خطأ براير {values.holdoutBrier ?? '—'} · المرجع {values.baselineBrier ?? '—'}</p>
      <p>نسبة النجاح في التدريب {values.positiveRate ?? '—'} وفي الاختبار {values.holdoutPositiveRate ?? '—'}</p>
      {(values.activationBlock || values.holdoutPositiveRate === 1 || values.holdoutPositiveRate === 0) &&
        <p className="text-warning">تحقق من تنوع النتائج وتحسن الدقة مقارنة بالمرجع قبل التفعيل.</p>}
    </> : <p>لا توجد نتائج لاختبار مستقل.</p>}
  </>;
  if (!values) return <>—</>;
  const metric = (name: string) => {
    const value = values[name];
    return typeof value === 'number' && Number.isFinite(value) ? value.toFixed(3) : '—';
  };
  return <>
    <p>Training AUC {metric('auc')}</p>
    {typeof values.holdout === 'number' && values.holdout > 0 ? <>
      <p>Held out {values.holdout} · Accuracy {metric('holdoutAccuracy')}</p>
      <p>Brier {metric('holdoutBrier')} · Baseline {metric('baselineBrier')}</p>
      <p>Positive rate · Training {metric('positiveRate')} · Held out {metric('holdoutPositiveRate')}</p>
      {typeof values.outcomeShift === 'number' && <p>Outcome rate change in the newest cohort · {(values.outcomeShift * 100).toFixed(1)} percentage points</p>}
      {typeof values.activationBlock === 'string' && <p className="text-warning">{values.activationBlock}</p>}
      {!values.activationBlock && (values.holdoutPositiveRate === 1 || values.holdoutPositiveRate === 0) &&
        <p className="text-warning">Only one outcome in the held-out records.</p>}
    </> : <p>No held-out evaluation recorded.</p>}
  </>;
}

type WindowMetrics = { predicted: number; observed: number; brier: number };
type Drift = { previousSample: number; recentSample: number } & (
  | { status: 'insufficient' | 'limited' }
  | { status: 'measured'; previous: WindowMetrics; recent: WindowMetrics;
      brierChange: number; winRateChange: number; predictionChange: number }
);

function DriftReview({ drift }: { drift: Drift }) {
  const ar = useContext(NavigationLocale) === 'ar';
  if (ar) {
    if (drift.status === 'limited') return <p>تعذرت المقارنة بسبب بلوغ الحد الأقصى للسجلات.</p>;
    if (drift.status !== 'measured') return <p>نحتاج إلى نتائج إضافية. الفترة السابقة {drift.previousSample} والأخيرة {drift.recentSample}.</p>;
    return <div>
      <p>خطأ براير السابق {drift.previous.brier.toFixed(3)} والأخير {drift.recent.brier.toFixed(3)}.</p>
      <p>التغير بالنقاط المئوية · التوقعات <bdi>{(drift.predictionChange * 100).toFixed(1)}</bdi> والنتائج الفعلية <bdi>{(drift.winRateChange * 100).toFixed(1)}</bdi></p>
      {Number(drift.brierChange.toFixed(3)) > 0 && <p className="text-warning">ارتفع خطأ التوقع. راجع الصفقات والبيانات قبل إعادة التدريب.</p>}
    </div>;
  }
  if (drift.status === 'limited') return <p>Comparison withheld because the review reached its record limit.</p>;
  if (drift.status !== 'measured') return (
    <p>More outcomes needed. Earlier period {drift.previousSample} · Recent period {drift.recentSample}.</p>
  );
  const signed = (value: number, digits: number) => {
    const rounded = Number(value.toFixed(digits));
    return (rounded > 0 ? '+' : '') + rounded.toFixed(digits);
  };
  return <div className="mt-1 space-y-1 border-l-2 border-outline-variant pl-3">
    <p>Earlier {drift.previousSample} deals · Brier {drift.previous.brier.toFixed(3)}.
      {' '}Recent {drift.recentSample} deals · Brier {drift.recent.brier.toFixed(3)}.</p>
    <p>Change in Brier {signed(drift.brierChange, 3)} · Predicted wins {signed(drift.predictionChange * 100, 1)} pp
      {' '}· Actual wins {signed(drift.winRateChange * 100, 1)} pp</p>
    {Number(drift.brierChange.toFixed(3)) > 0 &&
      <p className="text-warning">Prediction error rose. Review the deal mix and scoring inputs before retraining.</p>}
  </div>;
}

type OutcomeSummary = {
  comparison?: { split: string; days: number; minimumSample: number };
  asOf: string; since: string; reviewed: number;
  excluded: { timing: number; evidence: number };
  cohorts: { modelVersion: number | null; sample: number; wins: number; predicted: number; observed: number; brier: number; drift?: Drift | null }[];
};

function OutcomeReview({ token }: { token: string | null | undefined }) {
  const ar = useContext(NavigationLocale) === 'ar';
  const [summary, setSummary] = useState<OutcomeSummary | null>(null);
  const [message, setMessage] = useState('Checking closed deals...');
  useEffect(() => {
    const controller = new AbortController();
    setSummary(null);
    if (!token) {
      setMessage('Sign in to review outcomes.');
      return;
    }
    void fetch('/api/ai/models?outcomes=deals', {
      headers: { Authorization: 'Bearer ' + token }, cache: 'no-store', signal: controller.signal,
    }).then(async response => {
      if (!response.ok) throw new Error(String(response.status));
      const result = await response.json();
      if (!Array.isArray(result.data?.cohorts)) throw new Error();
      if (!controller.signal.aborted) setSummary(result.data);
    }).catch(error => {
      if (!controller.signal.aborted) setMessage(error.message === '403'
        ? 'Your role cannot review deal outcome fields.' : 'Could not verify closed deals. Refresh to retry.');
    });
    return () => controller.abort();
  }, [token]);
  const percent = (value: number) => (value * 100).toFixed(1) + '%';
  const verified = summary?.cohorts.reduce((n, row) => n + row.sample, 0) ?? 0;
  return <section className="mb-5 space-y-2 rounded-md border border-outline-variant p-4 text-sm" aria-label={ar ? 'نتائج توقع الصفقات' : 'Deal prediction results'}>
    <h2 className="font-semibold">{ar ? 'التوقعات والنتائج الفعلية للصفقات' : 'Predicted wins and actual outcomes'}</h2>
    {!summary ? <p role="status">{ar ? (message.startsWith('Checking') ? 'جارٍ التحقق من الصفقات المغلقة…' : message.startsWith('Your') ? 'لا تملك صلاحية مراجعة النتائج.' : 'تعذر تحميل النتائج. تحقق من تسجيل الدخول وأعد المحاولة.') : message}</p> : <>
      {summary.reviewed > 0 && <p className="font-semibold">{ar ? 'تغطية التوقعات الموثقة' : 'Verified prediction coverage'} · <bdi>{verified} / {summary.reviewed} ({percent(verified / summary.reviewed)})</bdi></p>}
      {ar ? <p>تمت مراجعة ما يصل إلى ألف صفقة مغلقة من {summary.since.slice(0,10)} إلى {summary.asOf.slice(0,10)} باستخدام آخر توقع محفوظ قبل الإغلاق.</p> :
      <p>Reviewed {summary.reviewed} accessible deals from {summary.since.slice(0, 10)} to {summary.asOf.slice(0, 10)}.
        {' '}The review checks up to 1,000 recent dated closures and uses the last saved score before close.</p>}
      {summary.comparison && summary.cohorts.some(row => row.drift) && (
        ar ? <p>مقارنة فترتين مدة كل منهما {summary.comparison.days} يومًا. تبدأ الفترة الأخيرة في {summary.comparison.split.slice(0,10)}. تتطلب كل فترة {summary.comparison.minimumSample} صفقة على الأقل تشمل الربح والخسارة لنفس الإصدار.</p> :
        <p>Comparing two {summary.comparison.days}-day periods by close time. The recent period starts
          {' '}{summary.comparison.split.slice(0, 16).replace('T', ' ')} UTC.
          {' '}Each period needs at least {summary.comparison.minimumSample} deals with wins and losses for the same model version.
          {' '}Changes in rates use percentage points (pp). These comparisons are descriptive.</p>
      )}
      {summary.cohorts.map(row => <div key={row.modelVersion ?? 'default'}>
        <strong>{ar ? (row.modelVersion == null ? 'التوقعات الافتراضية' : 'إصدار النموذج ' + row.modelVersion) : row.modelVersion == null ? 'Default estimates' : 'Deal model v' + row.modelVersion}</strong>
        {ar ? <> · ربح {row.wins} من {row.sample} · المتوقع {percent(row.predicted)} · الفعلي {percent(row.observed)} · خطأ براير {row.brier.toFixed(3)}</> : <>
        {' '}/ {row.wins} wins in {row.sample} / Predicted {percent(row.predicted)} / Actual {percent(row.observed)}
        {' '}/ Brier {row.brier.toFixed(3)}</>}
        <p>{ar ? 'الفرق بين النسبة المتوقعة والفعلية بالنقاط المئوية' : 'Predicted minus actual win rate in percentage points'} · <bdi>{((row.predicted - row.observed) * 100).toFixed(1)}</bdi></p>
        {row.drift && <DriftReview drift={row.drift} />}
      </div>)}
      {!summary.cohorts.length && <p>{ar ? 'لا توجد توقعات موثقة قبل الإغلاق.' : 'No verified scores before close yet.'}</p>}
      {ar ? <p>استُبعدت {summary.excluded.timing} صفقة بسبب توقيت التوقع و{summary.excluded.evidence} لعدم كفاية الأدلة. قد تتغير نتائج العينات الصغيرة بسرعة.</p> : <p>Excluded {summary.excluded.timing} without a valid pre-close time and {summary.excluded.evidence} without matching score evidence.
        {' '}These are observed outcomes. Small samples can change sharply with each close.</p>}
    </>}
  </section>;
}

function ModelList() {
  const ar = useContext(NavigationLocale) === 'ar';
  const modelName = (kind: string) => kind === 'deal_win' ? 'الفوز بالصفقة' : kind === 'lead_conversion' ? 'تحويل العملاء المحتملين' : kind;
  const canReview = useAuthStore(s => s.hasPermission('deals:read'));
  const canTrain = useAuthStore(s => s.hasPermission('settings:write'));
  const accessToken = useAuthStore((s) => s.accessToken);
  const [models, setModels] = useState<AiModel[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [retraining, setRetraining] = useState<string | null>(null);
  const [confirm, setConfirm] = useState('');
  const [lastResult, setLastResult] = useState<RetrainResult | null>(null);

  const authHeaders = useCallback(
    (): Record<string, string> =>
      accessToken ? { Authorization: `Bearer ${accessToken}` } : {},
    [accessToken]
  );

  const fetchModels = useCallback(async () => {
    setLoading(true);
    try {
      const res = await fetch('/api/ai/models', { headers: authHeaders() });
      if (!res.ok) throw new Error(`Model list request failed (${res.status})`);
      const body = await res.json();
      if (!Array.isArray(body.data)) throw new Error('Model list unavailable.');
      setModels(body.data);
      setError(null);
    } catch (err) {
      setModels([]);
      setError(err instanceof Error ? err.message : 'Unable to load AI models');
    } finally {
      setLoading(false);
    }
  }, [authHeaders]);

  useEffect(() => {
    void fetchModels();
  }, [fetchModels]);

  const retrain = async (kind: string) => {
    if (!canTrain || retraining) return;
    setRetraining(kind);
    setLastResult(null);
    try {
      const res = await fetch('/api/ai/models/retrain', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ kind }),
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body?.error?.message ?? `Retrain failed (${res.status})`);
      }
      const result = (body.data ?? body) as RetrainResult;
      setLastResult(result);
      if (result.activated) {
        notify.success(`Retrained ${kind} model`);
      }
      void fetchModels();
    } catch (err) {
      notify.error('Retrain failed', err instanceof Error ? err.message : undefined);
    } finally {
      setRetraining(null);
    }
  };

  async function restore(activeId: string) {
    if (!canTrain || retraining || confirm !== activeId) return;
    setRetraining('rollback');
    setLastResult(null);
    try {
      const res = await fetch('/api/ai/models/rollback', {
        method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ activeId }),
      });
      const body = await res.json();
      if (!res.ok || !body.success || !body.data) throw new Error(body?.error?.message || 'Check the active version before retrying.');
      notify.success(body.data.restoredVersion === null ? 'Restored default estimates' : 'Restored version ' + body.data.restoredVersion);
    } catch (err) {
      notify.error('Could not confirm rollback', err instanceof Error ? err.message : undefined);
    } finally {
      setConfirm('');
      await fetchModels();
      setRetraining(null);
    }
  }

  return (
    <div className="mx-auto max-w-3xl p-6">
      <div className="mb-6">
        <h1 className="text-xl font-semibold text-on-surface">{ar ? 'نماذج الذكاء الاصطناعي' : 'AI Models'}</h1>
        <p className="mt-0.5 text-sm text-on-surface-variant">
          {ar ? 'يُختبر النموذج على أحدث خُمس السجلات. يتطلب التفعيل اليدوي وجود النتيجتين وخطأ براير أقل من التقدير المرجعي. تظل النماذج المجدولة غير نشطة. لا يثبت هذا الاختبار التاريخي الأداء الفعلي.' : <>Manual retraining can replace the active model only when the evaluation includes both outcomes and beats the baseline. Scheduled candidates stay inactive.
          Evaluations use the newest fifth of labelled records by creation date.
          Lower Brier scores indicate smaller probability errors. The baseline predicts the training set’s positive rate.
          These retrospective checks use current record values and cannot establish live performance.</>}
        </p>
      </div>

      {error ? (
        <div className="mb-4 rounded-lg border border-warning/30 bg-warning-container px-4 py-3 text-sm text-on-warning-container">
          {ar ? 'تعذر تحميل النماذج.' : error}
          <button type="button" className="ms-3 underline" onClick={() => void fetchModels()}>{ar ? 'إعادة المحاولة' : 'Retry'}</button>
        </div>
      ) : null}

      {canReview && !error && !loading && <OutcomeReview token={accessToken} />}
      {lastResult ? (
        <div
          className={`mb-4 rounded-lg border px-4 py-3 text-sm ${
            lastResult.activated
              ? 'border-success/30 bg-success-container text-on-success-container'
              : 'border-warning/30 bg-warning-container text-on-warning-container'
          }`}
        >
          <p className="font-semibold">
            {ar ? (lastResult.activated ? 'تم تفعيل نموذج ' : 'لم يتغير نموذج ') + modelName(lastResult.kind) : lastResult.activated
              ? `Retrained the ${lastResult.kind} model.`
              : `No change to the ${lastResult.kind} model.`}
          </p>
          {lastResult.reason ? <p className="mt-0.5">{lastResult.reason}</p> : null}
          {typeof lastResult.sampleSize === 'number' ? (
            <p className="mt-0.5 text-xs">
              {ar ? 'العينات المصنفة' : 'Labelled samples:'} {lastResult.sampleSize}
              {typeof lastResult.minSampleSize === 'number'
                ? (ar ? ' / المطلوب ' + lastResult.minSampleSize : ` / ${lastResult.minSampleSize} required`)
                : ''}
            </p>
          ) : null}
          {lastResult.metrics && <Metrics values={lastResult.metrics} />}
        </div>
      ) : null}

      <div className="mb-4 flex flex-wrap gap-2">
        {canTrain && RETRAIN_KINDS.map((kind) => (
          <Button
            key={kind}
            variant="secondary"
            disabled={retraining !== null || !!confirm}
            onClick={() => void retrain(kind)}
          >
            {ar ? (retraining === kind ? 'جارٍ التدريب…' : 'إعادة تدريب نموذج ' + modelName(kind)) : retraining === kind ? `Retraining ${kind}…` : `Retrain ${kind}`}
          </Button>
        ))}
      </div>

      <div className="overflow-x-auto rounded-xl border border-outline-variant bg-surface">
        <table className="w-full text-sm">
          <thead className="border-b border-outline-variant bg-surface-container-low">
            <tr>
              <th className="px-4 py-3 text-start font-medium text-on-surface-variant">{ar ? 'النموذج' : 'Model'}</th>
              <th className="px-4 py-3 text-start font-medium text-on-surface-variant">{ar ? 'الإصدار' : 'Version'}</th>
              <th className="px-4 py-3 text-end font-medium text-on-surface-variant">{ar ? 'العينات' : 'Samples'}</th>
              <th className="px-4 py-3 text-start font-medium text-on-surface-variant">{ar ? 'المقاييس' : 'Metrics'}</th>
              <th className="px-4 py-3 text-center font-medium text-on-surface-variant">{ar ? 'الحالة' : 'Active'}</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-outline-variant">
            {loading ? (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-on-surface-variant">
                  {ar ? 'جارٍ تحميل النماذج…' : 'Loading models…'}
                </td>
              </tr>
            ) : error ? null : models.length === 0 ? (
              <tr>
                <td colSpan={5} className="px-4 py-8 text-center text-on-surface-variant">
                  {ar ? 'لم تُدرّب أي نماذج بعد.' : 'No models trained yet.'}
                </td>
              </tr>
            ) : (
              models.map((model) => {
                const active = model.isActive ?? model.active;
                return <tr key={model.id}>
                  <td className="px-4 py-3 font-medium capitalize text-on-surface">
                    {ar ? modelName(model.kind) : model.kind.replace(/[-_]/g, ' ')}
                    {model.trainedAt && <time className="block text-xs" dateTime={model.trainedAt}>{new Date(model.trainedAt).toLocaleString()}</time>}
                  </td>
                  <td className="px-4 py-3 font-mono text-xs text-on-surface-variant">{model.version}</td>
                  <td className="px-4 py-3 text-end text-on-surface">{model.sampleSize ?? '-'}</td>
                  <td className="px-4 py-3 text-xs text-on-surface-variant">
                    <Metrics values={model.metrics} />
                  </td>
                  <td className="px-4 py-3 text-center">
                    <span
                      className={`inline-flex rounded-full px-2 py-0.5 text-[11px] font-semibold ${
                        !active
                          ? 'bg-surface-container-high text-on-surface-variant'
                          : 'bg-success-container text-success'
                      }`}
                    >
                      {ar ? (active ? 'نشط' : active === undefined ? 'غير معروف' : model.metrics?.activationBlock ? 'موقوف' : model.metrics?.mode === 'candidate' ? 'مرشح' : 'غير نشط') : active ? 'Active' : active === undefined ? 'Unknown' : model.metrics?.activationBlock ? 'Held back' : model.metrics?.mode === 'candidate' ? 'Candidate' : 'Inactive'}
                    </span>
                    {canTrain && active && model.metrics?.mode === 'manual' && 'previousActiveId' in model.metrics &&
                      (confirm === model.id ? <div className="space-y-1">
                        <p>{ar ? (model.metrics.previousActiveId ? 'استعادة النموذج النشط السابق؟' : 'استعادة التقديرات الافتراضية؟') : model.metrics.previousActiveId ? 'Restore previous active model?' : 'Restore default estimates?'}</p>
                        <button disabled={!!retraining} className="p-2 text-error" onClick={() => void restore(model.id)}>{ar ? 'تأكيد الاستعادة' : 'Confirm rollback'}</button>
                        <button disabled={!!retraining} className="p-2" onClick={() => setConfirm('')}>{ar ? 'إلغاء' : 'Cancel'}</button>
                      </div> : <button disabled={!!retraining || !!confirm} className="p-2 text-primary" onClick={() => setConfirm(model.id)}>{ar ? 'استعادة' : 'Roll back'}</button>)}
                  </td>
                </tr>;
              })
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}
