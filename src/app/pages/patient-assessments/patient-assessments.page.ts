import {
  Component,
  OnInit,
  inject,
  signal,
  computed,

} from '@angular/core';
import { CommonModule } from '@angular/common';
import { ActivatedRoute, Router, RouterModule } from '@angular/router';
import { FormsModule } from '@angular/forms';

import {
  IonAvatar,
  IonButton,
  IonContent,
  IonFab,
  IonFabButton,
  IonHeader,
  IonIcon,
  IonItem,
  IonLabel,
  IonList,
  IonRefresher,
  IonRefresherContent,
  IonSearchbar,
  IonInput,
  IonNote,
  IonRadio,
  IonRadioGroup,
  IonSpinner,
  IonTitle,
  IonToolbar,
} from '@ionic/angular/standalone';

import { addIcons } from 'ionicons';
import {
  add,
  addOutline,
  analyticsOutline,
  bodyOutline,
  chevronBackOutline,
  chevronForwardOutline,
  imageOutline,
  locationOutline,
  logInOutline,
  logOutOutline,
  readerOutline,
  refreshOutline,
  schoolOutline,
  timeOutline,
  printOutline,
  shareOutline,
  documentsOutline,
  shieldCheckmarkOutline,
} from 'ionicons/icons';

import {
  AssessmentsService,
  MobileAssessment,
} from '../../services/assessments.service';
import { groupAssessmentsByWound, resolveWoundId } from '../../shared/wound-identity';
import { RESOLVED_WOUND_MESSAGE, WoundRecordLike, isLatestWoundResolved } from '../../shared/wound-resolution';
import { Subscription } from 'rxjs';
import { matchesClinicalVisitLink } from '../../shared/clinical-visit-link';
import { FieldVisit, VisitService } from '../../services/visit.service';
import { FieldWorkService } from '../../services/field-work.service';
import { ClinicalDocumentExportService, ClinicalDocumentKind } from '../../services/clinical-document-export.service';
import { VisitCompletenessService, WorkflowCompletionResult } from '../../services/visit-completeness.service';
import { ClinicalQualityCheckService, ClinicalQualityFinding } from '../../services/clinical-quality-check.service';
import {
  EVV_ATTESTATION_METHODS,
  EvvPatientAttestation,
  describeEvvLocation,
} from '../../shared/evv';

// Helper local pour nettoyer les ids qui ressemblent à "[Signal: xxx]"
function normalizePatientId(raw: string | null): string {
  const s = (raw ?? '').toString().trim();
  if (s.startsWith('[Signal:') && s.endsWith(']')) {
    // on enlève "[Signal:" et "]"
    return s.substring('[Signal:'.length, s.length - 1).trim();
  }
  return s;
}


@Component({
  selector: 'app-patient-assessments',
  standalone: true,
  imports: [
    CommonModule,
    FormsModule,
    RouterModule,
    // Ionic standalone resolves ion-* through these component classes.
    // IonicModule (the NgModule API) sat here instead, which registers
    // nothing for a standalone component: the tags fell through as
    // unknown elements and the page rendered as bare HTML.
    IonAvatar,
    IonButton,
    IonContent,
    IonFab,
    IonFabButton,
    IonHeader,
    IonIcon,
    IonItem,
    IonLabel,
    IonList,
    IonRefresher,
    IonRefresherContent,
    IonSearchbar,
    IonSpinner,
    IonTitle,
    IonToolbar,
    IonNote,
    IonInput,
    IonRadio,
    IonRadioGroup,
  ],
  templateUrl: './patient-assessments.page.html',
  styleUrls: ['./patient-assessments.page.scss'],
})
export class PatientAssessmentsPage implements OnInit {

  patientId = normalizePatientId(this.route.snapshot.paramMap.get('patientId'));
  roundId = this.route.snapshot.queryParamMap.get('roundId') || '';
  appointmentId = this.route.snapshot.queryParamMap.get('appointmentId') || '';
  woundVisitId = this.route.snapshot.queryParamMap.get('woundVisitId') || '';
  contextWoundId = this.route.snapshot.queryParamMap.get('woundId') || '';
  contextEpisodeId = this.route.snapshot.queryParamMap.get('episodeId') || '';
  constructor(
    private route: ActivatedRoute,
    private router: Router,
    private assessmentsSvc: AssessmentsService,
  ) {
    // Ionic standalone has no global icon registry: every page registers
    // the icons it names, or they render blank.
    addIcons({
      add,
      addOutline,
      analyticsOutline,
      bodyOutline,
      chevronBackOutline,
      chevronForwardOutline,
      imageOutline,
      locationOutline,
      logInOutline,
      logOutOutline,
      readerOutline,
      refreshOutline,
      schoolOutline,
      timeOutline,
      printOutline,
      shareOutline,
      documentsOutline,
      shieldCheckmarkOutline,
    });
  }

  // ---------------------------------------------------------------- EVV

  /** The open visit for this clinician on this patient, if any. */
  openVisit = signal<FieldVisit | null>(null);
  evvBusy = signal(false);
  evvMessage = signal<string>('');
  private woundRecordsSub?: Subscription;
  evvCompleted = signal(false);
  evvBusySince = 0;

  private readonly visits = inject(VisitService);
  private readonly fieldWork = inject(FieldWorkService);
  private readonly documentExport = inject(ClinicalDocumentExportService);
  private readonly completenessService = inject(VisitCompletenessService);
  private readonly qualityService = inject(ClinicalQualityCheckService);
  documentBusy = signal(false);
  workflowCompletion = signal<WorkflowCompletionResult | null>(null);
  qualityFindings = signal<ClinicalQualityFinding[]>([]);
  readinessBusy = signal(false);

  private async refreshOpenVisit(): Promise<void> {
    try {
      const visit = await this.withTimeout(
        this.visits.openVisit(this.patientId),
        8_000,
        'Visit status refresh timed out.'
      );
      this.openVisit.set(visit);
      if (visit) this.evvCompleted.set(false);
      if (visit?.id && !this.woundVisitId) {
        this.woundVisitId = visit.id;
        this.assessmentVisitLink.set({visitId:this.woundVisitId,appointmentId:this.appointmentId});
        if (this.appointmentId) {
          void this.fieldWork.linkWoundVisit(this.appointmentId, this.patientId, visit.id).catch((error) => {
            console.warn('[ClinicalCommand] unable to self-heal appointment visit linkage', error);
          });
        }
      }
      void this.refreshReadiness();
    } catch {
      // A denied, failed or stalled read must not leave EVV controls stuck.
      // Keep the existing visit state when one is already known.
      if (!this.openVisit()) this.openVisit.set(null);
    }
  }

  async checkIn(): Promise<void> {
    if (this.evvBusy()) return;
    this.startEvvBusy();
    this.evvMessage.set('');
    try {
      const result = await this.withTimeout(
        this.visits.checkIn(
          this.patientId,
          'routine',
          {
            appointmentId: this.appointmentId || null,
            woundVisitId: null,
          }
        ),
        30_000,
        'Check-in did not finish in time. The app released the EVV controls so you can retry safely.'
      );
      this.woundVisitId = result.visitId;
      this.assessmentVisitLink.set({visitId:this.woundVisitId,appointmentId:this.appointmentId});
      this.evvCompleted.set(false);
      const { location } = result;
      if (result.syncStatus === 'queued') {
        // Keep the bedside workflow usable immediately. The encrypted durable
        // mutation is already on-device and will replay in order when
        // Firestore responds; do not force the clinician to wait on WAN.
        this.openVisit.set({
          id: result.visitId,
          patientId: this.patientId,
          visitType: 'routine',
          status: 'planned',
          appointmentId: this.appointmentId || null,
          woundId: null,
          episodeId: null,
          clinicianUid: null,
          clinicianName: null,
          clinicianRole: null,
          checkIn: result.checkpoint,
          checkOut: null,
        });
        void this.refreshReadiness();
        this.evvMessage.set(
          location.status === 'captured'
            ? 'Checked in. Arrival is saved securely on this device and syncing.'
            : `Checked in. Arrival is saved securely on this device and syncing; location was not captured (${describeEvvLocation(location).toLowerCase()}).`
        );
      } else {
        await this.refreshOpenVisit();
        this.evvMessage.set(
          location.status === 'captured'
            ? 'Checked in.'
            : `Checked in — but the location was not captured (${describeEvvLocation(location).toLowerCase()}).`
        );
      }
    } catch (error: any) {
      this.evvMessage.set(error?.message ?? 'Could not check in.');
    } finally {
      this.clearEvvBusy();
    }
  }

  // ------------------------------------------- patient attestation

  /** The attestation panel is open, between "Check out" and confirming. */
  attesting = signal(false);
  attestMethod = signal<EvvPatientAttestation['method'] | null>(null);
  attestName = signal('');
  attestRelationship = signal('patient');
  attestReason = signal('');
  readonly attestationMethods = EVV_ATTESTATION_METHODS;

  /** Check-out asks first. The person who can attest is standing there
   *  once; the web app cannot ask them because it does not travel. */
  beginCheckOut(): void {
    if (!this.openVisit()) return;

    // Never leave the checkout affordance permanently disabled because a
    // previous geolocation/network operation failed to settle. If the busy
    // state is older than the watchdog window, treat it as stale and recover.
    if (this.evvBusy()) {
      if (!this.evvBusySince || Date.now() - this.evvBusySince > 30_000) {
        this.clearEvvBusy();
        this.evvMessage.set('Recovered from a stalled EVV action. You can continue checkout.');
      } else {
        return;
      }
    }

    this.attestMethod.set(null);
    this.attestName.set('');
    this.attestReason.set('');
    this.evvMessage.set('');
    this.attesting.set(true);
  }

  cancelAttestation(): void {
    this.attesting.set(false);
  }

  needsName(): boolean {
    return this.attestationMethods.find((m) => m.value === this.attestMethod())?.needsName ?? false;
  }

  needsReason(): boolean {
    return this.attestationMethods.find((m) => m.value === this.attestMethod())?.needsReason ?? false;
  }

  /**
   * Leave without recording one.
   *
   * Deliberately offered. An ABSENT attestation means nobody was asked,
   * which is a reportable state -- forcing a choice here would push a
   * clinician into picking 'not_required' to get out of the screen, and
   * that is a false statement rather than a missing one.
   */
  async checkOutWithoutAttestation(): Promise<void> {
    this.attesting.set(false);
    await this.checkOut(null);
  }

  async confirmAttestation(): Promise<void> {
    const method = this.attestMethod();
    if (!method) return;
    this.attesting.set(false);
    await this.checkOut({
      method,
      attestedByName: this.attestName(),
      relationship: this.attestRelationship(),
      reason: this.attestReason(),
    });
  }

  async checkOut(attestation: Parameters<VisitService['checkOut']>[2] = null): Promise<void> {
    const visit = this.openVisit();
    if (!visit || this.evvBusy()) return;

    if (this.visits.hasPendingCheckout(visit.id)) {
      this.openVisit.set(null);
      this.attesting.set(false);
      this.evvMessage.set('Checkout is already saved securely on this device and queued for sync.');
      return;
    }

    this.startEvvBusy();
    this.evvMessage.set('');
    try {
      const { location, syncStatus } = await this.withTimeout(
        this.visits.checkOut(this.patientId, visit.id, attestation),
        30_000,
        'Checkout could not be stored on this device in time. Try again once.'
      );

      if (this.appointmentId) {
        await this.withTimeout(
          this.fieldWork.completeVisit(this.appointmentId),
          15_000,
          'Departure was saved, but appointment completion is still syncing.'
        ).catch(() => undefined);
      }

      this.attesting.set(false);
      this.openVisit.set(null);
      this.evvCompleted.set(true);
      this.evvMessage.set(
        syncStatus === 'queued'
          ? 'Checked out. Departure is saved securely on this device and syncing in the background.'
          : location.status === 'captured'
            ? 'Checked out. Visit completed.'
            : `Checked out. Departure location was not captured (${describeEvvLocation(location).toLowerCase()}).`
      );
    } catch (error: any) {
      this.evvMessage.set(error?.message ?? 'Could not check out.');
    } finally {
      this.clearEvvBusy();
    }
  }

  private startEvvBusy(): void {
    this.evvBusySince = Date.now();
    this.evvBusy.set(true);
  }

  private clearEvvBusy(): void {
    this.evvBusySince = 0;
    this.evvBusy.set(false);
  }

  private async withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        promise,
        new Promise<T>((_, reject) => {
          timer = setTimeout(() => reject(new Error(message)), ms);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  locationText(): string {
    return describeEvvLocation(this.openVisit()?.checkIn?.location);
  }

  patientName = signal<string>('Patient');

  loading = signal(true);
  errorMsg = signal('');
  /** Every assessment document, ungrouped. The screen shows wounds, not
   *  documents -- see `wounds` below. */
  assessments = signal<MobileAssessment[]>([]);
  private assessmentVisitLink = signal({visitId:this.woundVisitId,appointmentId:this.appointmentId});
  visitAssessments = computed(() => this.assessments().filter(a => matchesClinicalVisitLink(a,
    this.assessmentVisitLink())));

  search = signal('');

  /**
   * ONE ROW PER WOUND, NOT PER ASSESSMENT.
   *
   * This list used to show every assessment document, which was right only
   * while every assessment WAS its own wound. Now that a re-evaluation
   * carries its parent's woundId, showing them ungrouped puts the same wound
   * on screen twice -- and the second row reads as a second wound to dress,
   * with its own healing trajectory, in an app whose whole job is to say how
   * many wounds this patient has.
   *
   * Grouped by the same rule the web registry uses, so the two agree.
   */
  /** Wound records: clinicalStatus / reopenedAt decide which wounds are resolved. */
  woundRecords = signal<Record<string, WoundRecordLike>>({});

  private currentGroups = computed(() =>
    groupAssessmentsByWound(this.assessments()).filter(group => group.latest.woundLifecycleStatus !== 'archived').map((group) => ({
      ...group.latest,
      assessmentCount: group.assessmentCount,
      resolved: isLatestWoundResolved(group.latest, resolveWoundId(group.latest), this.woundRecords()),
    })));

  /** Active wounds only: a resolved wound leaves this list until it is reopened. */
  wounds = computed(() => this.currentGroups().filter(w => !w.resolved));
  resolvedWounds = computed(() => this.currentGroups().filter(w => w.resolved));
  reopening = signal('');

  filteredAssessments = computed(() => {
    const q = this.search().toLowerCase().trim();
    const list = this.wounds();
    if (!q) return list;

    return list.filter(a =>
      (a.type || '').toLowerCase().includes(q) ||
      (a.location || '').toLowerCase().includes(q) ||
      (a.stage || '').toLowerCase().includes(q)
    );
  });

  ngOnInit(): void {
    this.route.queryParamMap.subscribe(params => {
      this.roundId = params.get('roundId') || '';
      this.appointmentId = params.get('appointmentId') || '';
      // Schedule is the canonical physical encounter. A woundVisitId query
      // parameter is only a compatibility alias from older links.
      this.woundVisitId = params.get('fieldEncounterVisitId') || params.get('woundVisitId') || this.appointmentId || '';
      this.contextWoundId = params.get('woundId') || '';
      this.contextEpisodeId = params.get('episodeId') || '';
      this.assessmentVisitLink.set({visitId:this.woundVisitId,appointmentId:this.appointmentId});
      if (this.patientId && this.woundVisitId) {
        void this.trackVisitStep('clinical_command', `/tabs/skin-wound/${this.patientId}/assessments`);
      }
    });

    this.route.paramMap.subscribe(params => {
      const id = params.get('patientId');
      this.patientId = normalizePatientId(id);

      if (id) {
        this.clearEvvBusy();
        this.attesting.set(false);
        this.load(id);
        this.loadPatient(id);
        void this.refreshOpenVisit();
        void this.refreshReadiness();
      }
    });
  }

  private loadPatient(patientId: string) {
    this.assessmentsSvc.getPatient(patientId).subscribe(p => {
      if (p) this.patientName.set(p.name);
    });
  }

  load(patientId: string, ev?: CustomEvent) {
    this.loading.set(true);
    this.errorMsg.set('');

    this.woundRecordsSub?.unsubscribe();
    this.woundRecordsSub = this.assessmentsSvc.listWoundRecords(patientId).subscribe({
      next: records => this.woundRecords.set(records),
      error: err => console.warn('[PatientAssessments] wound records unavailable', err),
    });
    this.assessmentsSvc.listForPatient(patientId).subscribe({
      next: list => {
        this.assessments.set(list);
        this.loading.set(false);
        void this.refreshReadiness();
        ev?.detail.complete();
      },
      error: err => {
        console.error(err);
        this.errorMsg.set('Unable to load assessments');
        this.loading.set(false);
        ev?.detail.complete();
      },
    });
  }

  async refreshReadiness(): Promise<void> {
    if (!this.patientId || this.readinessBusy()) return;
    this.readinessBusy.set(true);
    try {
      const [completion, findings] = await Promise.all([
        this.completenessService.evaluate(
          this.patientId,
          this.openVisit()?.visitType || 'routine',
          new Date(),
          {
            visitId: this.woundVisitId || null,
            appointmentId: this.appointmentId || null,
          }
        ),
        this.qualityService.evaluatePatient(this.patientId),
      ]);
      this.workflowCompletion.set(completion);
      this.qualityFindings.set(findings);
    } catch {
      // Readiness is advisory and must never take down the chart.
    } finally {
      this.readinessBusy.set(false);
    }
  }

  workflowLabel(circle: string): string {
    const labels: Record<string, string> = {
      visit: 'Visit / check-in',
      assessment: 'Patient assessment',
      braden: 'Braden',
      systemic: 'Physical assessment',
      carePlan: 'Care plan',
      order: 'Order',
      education: 'Education',
      woundAssessment: 'Wound assessment',
      progressNote: 'Progress note',
    };
    return labels[circle] || circle;
  }

  doRefresh(ev: CustomEvent) {
    const id = this.patientId;
    if (!id) return ev.detail.complete();
    this.load(id, ev);
  }

  formatDate(d?: Date) {
    if (!d) return '—';
    return d.toLocaleDateString(undefined, {
      month: 'short',
      day: '2-digit',
      year: 'numeric',
    });
  }

  prettyStatus(a: MobileAssessment): string {
    switch ((a.status || 'unknown').toLowerCase()) {
      case 'new':           return 'New';
      case 'deteriorating': return 'Deteriorating';
      case 'stalled':       return 'Stalled';
      case 'stable':        return 'Stable';
      case 'improving':     return 'Improving';
      case 'monitoring':    return 'Monitoring';
      default:              return 'Unknown';
    }
  }

  openAssessment(a: MobileAssessment) {
    if (!a?.id || !this.patientId) return;
    void this.trackVisitStep('wound_assessment', `/tabs/skin-wound/${this.patientId}/assessments/${a.id}`);
    this.router.navigate([
      '/tabs',
      'skin-wound',
      this.patientId,
      'assessments',
      a.id,
    ], { queryParams: this.visitQueryParams() });
  }

  openPatientAssessment() {
    this.navigateVisitStep('assessment', ['/tabs', 'skin-wound', this.patientId, 'general-assessment']);
  }

  /** Braden Scale for this patient -- a risk score, not a wound record. */
  openBraden() {
    this.navigateVisitStep('braden', ['/tabs', 'skin-wound', this.patientId, 'braden']);
  }

  openSystemicAssessment() {
    this.navigateVisitStep('physical_assessment', ['/tabs', 'skin-wound', this.patientId, 'systemic-assessment']);
  }

  openCarePlan() {
    const wounds = this.wounds();
    const contextualWoundId = this.contextWoundId || this.openVisit()?.woundId || '';
    const target = contextualWoundId
      ? wounds.find((assessment) => resolveWoundId(assessment) === contextualWoundId)
      : wounds.length === 1 ? wounds[0] : null;

    if (!target) {
      this.evvMessage.set(
        wounds.length > 1
          ? 'Choose the wound below, then open its care plan.'
          : 'Complete a wound assessment before creating its care plan.'
      );
      return;
    }

    this.openWoundCarePlan(target);
  }

  /** Start a consultation against the existing canonical wound. */
  openTelehealth(assessment: MobileAssessment): void {
    const woundId = resolveWoundId(assessment);
    if (!this.patientId || !woundId) return;
    void this.router.navigate(['/tabs/telehealth'], {queryParams: {patientId: this.patientId, woundId}});
  }

  /** Open the plan for one explicit wound assessment, never a generic patient plan. */
  openWoundCarePlan(assessment: MobileAssessment): void {
    const woundId = resolveWoundId(assessment);
    if (!this.patientId || !assessment?.id || !woundId) return;

    const params: Record<string, string> = {
      ...(this.encounterQueryParams() || {}),
      woundId,
    };
    const episodeId = assessment.episodeId ||
      (woundId === this.contextWoundId ? this.contextEpisodeId : '');
    if (episodeId) params['episodeId'] = episodeId;

    const commands = [
      '/tabs', 'skin-wound', this.patientId,
      'assessments', assessment.id, 'care-plan',
    ];
    const route = commands.join('/').replace(/\/+/g, '/');
    void this.trackVisitStep('care_plan', route.startsWith('/') ? route : '/' + route);
    void this.router.navigate(commands, { queryParams: params });
  }

  openOrders() {
    this.navigateVisitStep('orders', ['/tabs', 'skin-wound', this.patientId, 'orders']);
  }

  openPatientDocuments() {
    if (!this.patientId) return;
    void this.router.navigate(['/tabs', 'skin-wound', this.patientId, 'documents']);
  }

  openSignatureCenter() {
    if (!this.patientId) return;
    void this.router.navigate(
      ['/tabs', 'skin-wound', this.patientId, 'signatures'],
      { queryParams: this.visitQueryParams() }
    );
  }

  /**
   * The wound progress note for this visit -- assembled from the
   * assessments, the Braden, the orders and the education, not retyped.
   */
  openWoundNote() {
    this.navigateVisitStep('progress_note', ['/tabs', 'skin-wound', this.patientId, 'wound-note']);
  }

  /** What the patient or caregiver was taught, on this visit. */
  openEducation() {
    this.navigateVisitStep('education', ['/tabs', 'skin-wound', this.patientId, 'education']);
  }

  newAssessment() {
    if (!this.patientId) return;
    void this.trackVisitStep('wound_assessment', `/tabs/skin-wound/${this.patientId}/assessments/new`);
    this.router.navigate(
      ['/tabs', 'skin-wound', this.patientId, 'assessments', 'new'],
      // A brand-new wound keeps only encounter identity. Carrying the last
      // woundId here would silently turn "New wound" into a re-evaluation.
      { queryParams: this.encounterQueryParams() },
    );
  }

  openWoundOverview(): void {
    void this.router.navigate(
      ['/tabs/skin-wound', this.patientId, 'wound-overview'],
      { queryParams: this.visitQueryParams() },
    );
  }

  // ✅ NOUVEAU : ouvrir l’historique de la plaie de cette évaluation
  openWoundHistory(a: MobileAssessment) {
    const woundId = a.woundId || a.id; // fallback pour les anciens docs
    this.router.navigate([
      '/tabs',
      'skin-wound',
      this.patientId,
      'wounds',
      woundId,
      'history',
    ]);
  }

  /** 🔁 Nouvelle évaluation pour cette même plaie */
  async reEvaluate(a: MobileAssessment) {
    const woundId = resolveWoundId(a as any);
    if (!woundId) return;
    if (isLatestWoundResolved(a, woundId, this.woundRecords())) {
      this.errorMsg.set(RESOLVED_WOUND_MESSAGE);
      return;
    }
    if (this.woundVisitId || this.appointmentId) {
      try {
        const existing = await this.assessmentsSvc.assessmentForVisit(this.patientId,woundId,
          {visitId:this.woundVisitId,appointmentId:this.appointmentId});
        if (existing && window.confirm('An assessment already exists for this wound and visit. Open it for review instead of entering the same findings again?')) {
          this.openAssessment(existing); return;
        }
      } catch { this.errorMsg.set('Unable to check this visit’s existing assessment. Retry before creating another.'); return; }
    }

    // The label rides along so the form can say WHICH wound is being
    // re-evaluated without a second read. It is display only -- `woundId`
    // is what keeps the assessment on the same timeline.
    const woundLabel = [a.type, a.location].filter(Boolean).join(' — ');

    this.router.navigate(
      ['/tabs', 'skin-wound', this.patientId, 'assessments', 'new'],
      { queryParams: { ...this.visitQueryParams(), woundId, woundLabel } },
    );
  }

  /** Explicit reopening (recurrence or reopened wound) before a new reevaluation. */
  async reopenWound(a: MobileAssessment): Promise<void> {
    const woundId = resolveWoundId(a as any);
    if (!woundId || this.reopening()) return;
    const reason = window.prompt('Why is this resolved wound being reopened? (recurrence, reopened wound…)');
    if (reason === null) return;
    this.reopening.set(woundId);
    this.errorMsg.set('');
    try {
      await this.assessmentsSvc.reopenResolvedWound(this.patientId, woundId, reason);
      this.evvMessage.set('Wound reopened. It is back on the active list and can be reevaluated.');
    } catch (error: any) {
      this.errorMsg.set(error?.message || 'The wound could not be reopened. Please retry.');
    } finally {
      this.reopening.set('');
    }
  }

  private encounterQueryParams(): Record<string, string> | undefined {
    const params: Record<string, string> = {};
    if (this.roundId) params['roundId'] = this.roundId;
    if (this.appointmentId) params['appointmentId'] = this.appointmentId;
    if (this.woundVisitId) params['woundVisitId'] = this.woundVisitId;
    return Object.keys(params).length ? params : undefined;
  }

  private visitQueryParams(): Record<string, string> | undefined {
    const params = { ...(this.encounterQueryParams() || {}) };
    // patient_visit is wound-neutral at the visit document level. Preserve
    // the exact wound/episode returned by the assessment batch instead of
    // reading singular woundId/episodeId from the physical visit.
    const active = this.openVisit();
    const woundId = this.contextWoundId || active?.woundId || '';
    const episodeId = this.contextEpisodeId || active?.episodeId || '';
    if (woundId) params['woundId'] = woundId;
    if (episodeId) params['episodeId'] = episodeId;
    return Object.keys(params).length ? params : undefined;
  }

  private async trackVisitStep(step: string, route: string): Promise<void> {
    if (!this.woundVisitId) return;
    try {
      await this.visits.recordJourneyStep(
        this.patientId,
        this.woundVisitId,
        this.appointmentId || null,
        step,
        route
      );
    } catch (error) {
      // Journey telemetry must never block clinical documentation.
      console.warn('[VisitJourney] Unable to persist workflow step', step, error);
    }
  }

  private navigateVisitStep(step: string, commands: any[]): void {
    if (!this.patientId) return;
    const route = commands.join('/').replace(/\/+/g, '/');
    void this.trackVisitStep(step, route.startsWith('/') ? route : '/' + route);
    void this.router.navigate(commands, { queryParams: this.visitQueryParams() });
  }

  async printClinicalDocument(kind: ClinicalDocumentKind, recordId?: string): Promise<void> {
    if (!this.patientId || this.documentBusy()) return;
    this.documentBusy.set(true);
    this.evvMessage.set('');
    try {
      await this.documentExport.printSection(this.patientId, kind, recordId);
    } catch (error: any) {
      this.evvMessage.set(error?.message ?? 'The printable clinical document could not be generated.');
    } finally {
      this.documentBusy.set(false);
    }
  }

  async shareClinicalDocument(kind: ClinicalDocumentKind, recordId?: string): Promise<void> {
    if (!this.patientId || this.documentBusy()) return;
    this.documentBusy.set(true);
    this.evvMessage.set('');
    try {
      const result = await this.documentExport.shareSection(this.patientId, kind, recordId);
      if (result === 'print') {
        this.evvMessage.set('Direct file sharing is unavailable on this device. The printable document was opened instead.');
      }
    } catch (error: any) {
      if (error?.name !== 'AbortError') {
        this.evvMessage.set(error?.message ?? 'The clinical document could not be shared.');
      }
    } finally {
      this.documentBusy.set(false);
    }
  }

  async printVisitPacket(): Promise<void> {
    if (!this.patientId || this.documentBusy()) return;
    this.documentBusy.set(true);
    this.evvMessage.set('');
    try {
      await this.documentExport.printVisitPacket(this.patientId, this.woundVisitId, this.appointmentId);
    } catch (error: any) {
      this.evvMessage.set(error?.message ?? 'The visit packet could not be generated.');
    } finally {
      this.documentBusy.set(false);
    }
  }

  async shareVisitPacket(): Promise<void> {
    if (!this.patientId || this.documentBusy()) return;
    this.documentBusy.set(true);
    this.evvMessage.set('');
    try {
      const result = await this.documentExport.shareVisitPacket(this.patientId, this.woundVisitId, this.appointmentId);
      if (result === 'print') {
        this.evvMessage.set('Direct file sharing is unavailable on this device. The printable visit packet was opened instead.');
      }
    } catch (error: any) {
      if (error?.name !== 'AbortError') {
        this.evvMessage.set(error?.message ?? 'The visit packet could not be shared.');
      }
    } finally {
      this.documentBusy.set(false);
    }
  }

  back() {
    if (this.roundId) {
      this.router.navigate(['/tabs', 'wound-rounds', this.roundId], {
        queryParams: { patientId: this.patientId },
      });
      return;
    }
    this.router.navigate(['/tabs', 'patients']);
  }
}
