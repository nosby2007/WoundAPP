// src/app/services/assessments.service.ts
import { inject, Injectable } from '@angular/core';
import {
  Firestore,
  collection,
  collectionData,
  query,
  orderBy,
  doc,
  docData,
  getDoc,
  getDocs,
  addDoc,
  setDoc,
  updateDoc,
  serverTimestamp,
  writeBatch,
  arrayUnion,
  runTransaction,
} from '@angular/fire/firestore';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { Storage, ref, uploadString, getDownloadURL } from '@angular/fire/storage';
import { ClinicalIdentityService } from './clinical-identity.service';
import { ClinicalAuditService } from './clinical-audit.service';
import { normalizeFieldRole } from './field-role-policy.service';
import { ClinicalVisitLink, matchesClinicalVisitLink } from '../shared/clinical-visit-link';
import { normalizeWoundAnatomy, WoundAnatomyPosition } from '../shared/wound-anatomy';
import { localIsoDate } from '../shared/place-of-service';
import { RESOLVED_WOUND_MESSAGE, WoundRecordLike, clinicalStatusForProgress, isWoundResolved } from '../shared/wound-resolution';

export interface FieldAssessmentContext {
  appointmentId?: string | null;
  fieldEncounterVisitId?: string | null;
  /** True only for the first assessment that establishes a brand-new wound. */
  newWound?: boolean;
}

export interface AssessmentVisitLinkResult {
  assessmentId: string;
  visitId: string | null;
  appointmentId: string | null;
  fieldEncounterVisitId: string | null;
  woundId: string;
  episodeId: string | null;
}

export interface MobileAssessment {
  id: string;
  woundId?: string;
  episodeId?: string;
  type?: string;
  stage?: string;
  location?: string;
  acquired?: string;
  status?: string;
  assessedAt?: Date;
  photoURL?: string;
  visitId?: string | null;
  woundVisitId?: string | null;
  fieldEncounterVisitId?: string | null;
  appointmentId?: string | null;
  authorName?: string | null;
  reviewed?: boolean;
  anatomy?: WoundAnatomyPosition | null;
  woundLifecycleStatus?: 'active' | 'archived';
  measurements?: {
    length: number | null;
    width: number | null;
    depth: number | null;
    area: number | null;
    volume: number | null;
  };
}

@Injectable({ providedIn: 'root' })
export class AssessmentsService {
  private firestore = inject(Firestore);
  private storage = inject(Storage);
  private clinicalIdentity = inject(ClinicalIdentityService);
  private audit = inject(ClinicalAuditService);

  listForPatient(patientId: string): Observable<MobileAssessment[]> {
    const colRef = collection(this.firestore, `patients/${patientId}/woundAssessments`);
    const q = query(colRef, orderBy('createdAt', 'desc'));
    return collectionData(q, { idField: 'id' }).pipe(
      map((docs: any[]) => docs.map((d) => ({
        id: d.id,
        woundId: d.woundId || null,
        episodeId: d.episodeId || null,
        type: d.describe?.type || d.type || 'Unknown',
        stage: d.describe?.stage || d.stage,
        location: d.describe?.location || d.location || 'Unknown',
        acquired: (d.describe?.acquired || d.acquired || '').toString().toLowerCase(),
        status: (d.progress?.status || d.status || 'unknown').toString().toLowerCase(),
        assessedAt: d.assessedAt?.toDate ? d.assessedAt.toDate()
          : d.createdAt?.toDate ? d.createdAt.toDate()
          : d.assessedAt ? new Date(d.assessedAt)
          : d.createdAt ? new Date(d.createdAt) : undefined,
        photoURL: d.photoURL || null,
        visitId: d.visitId || null, woundVisitId: d.woundVisitId || null,
        fieldEncounterVisitId: d.fieldEncounterVisitId || null, appointmentId: d.appointmentId || null,
        authorName: d.authorIdentity?.displayName || d.createdByName || null,
        reviewed: d.providerReview?.reviewed === true,
        anatomy: normalizeWoundAnatomy(d.describe?.anatomy),
        woundLifecycleStatus: d.woundLifecycle?.status === 'archived' ? 'archived' : 'active',
        measurements: this.mobileMeasurements(d.measurements),
      })))
    );
  }

  /** Wound records by id: their clinicalStatus / reopenedAt decide what is resolved. */
  listWoundRecords(patientId: string): Observable<Record<string, WoundRecordLike>> {
    return collectionData(collection(this.firestore, `patients/${patientId}/wounds`), { idField: 'id' }).pipe(
      map((docs: any[]) => Object.fromEntries(docs.map((d) => [d.id, { clinicalStatus: d.clinicalStatus ?? null, reopenedAt: d.reopenedAt ?? null }]))),
    );
  }

  /** Same rule as JADE-SHOP and the Firestore rules: refuse a reevaluation of a resolved wound. */
  async assertWoundAcceptsReevaluation(patientId: string, woundId: string): Promise<void> {
    const [woundSnap, latest] = await Promise.all([
      getDoc(doc(this.firestore, `patients/${patientId}/wounds/${woundId}`)),
      this.getLatestRawForWound(patientId, woundId),
    ]);
    const wound = woundSnap.exists() ? (woundSnap.data() as WoundRecordLike) : null;
    if (isWoundResolved(latest ? { progressStatus: latest.progress?.status ?? latest.status, assessedAt: latest.assessedAt ?? latest.createdAt } : null, wound)) {
      throw new Error(RESOLVED_WOUND_MESSAGE);
    }
  }

  /**
   * Explicit reactivation of a resolved wound (recurrence or reopened wound), as in
   * JADE-SHOP. Only after this may a new reevaluation be documented on it.
   */
  async reopenResolvedWound(patientId: string, woundId: string, reason: string): Promise<void> {
    const actor = await this.clinicalIdentity.requireCurrentIdentity();
    const text = (reason || '').trim().slice(0, 500);
    if (text.length < 5) throw new Error('Enter a reopening reason of at least 5 characters.');
    const woundRef = doc(this.firestore, `patients/${patientId}/wounds/${woundId}`);
    const woundSnap = await getDoc(woundRef);
    const now = serverTimestamp();
    const updatedBy = { uid: actor.uid, displayName: actor.displayName, role: actor.role, credentials: actor.credentials ?? null, npi: actor.npi ?? null };
    const reopen = { clinicalStatus: 'active', reopenedAt: now, reopenedByUid: actor.uid, reopenReason: text, updatedAt: now, updatedBy };
    if (woundSnap.exists()) {
      const wound = woundSnap.data() as any;
      const workflow = wound.workflow ? {
        ...wound.workflow,
        state: 'in_progress',
        history: [...(wound.workflow.history ?? []), {
          fromState: wound.workflow.state ?? 'created', toState: 'in_progress', occurredAt: new Date(), actor: updatedBy,
          comment: `Resolved wound reopened: ${text}`,
        }],
      } : null;
      await updateDoc(woundRef, { ...reopen, ...(workflow ? { workflow } : {}) });
    } else {
      // Legacy wound documented before wound records existed.
      const patient = (await getDoc(doc(this.firestore, `patients/${patientId}`))).data() as any;
      await setDoc(woundRef, {
        orgId: patient?.orgId ?? patient?.orgID ?? actor.orgId,
        facilityId: patient?.facilityId ?? patient?.primaryFacilityId ?? null,
        patientId, ...reopen, createdAt: now, createdBy: updatedBy,
      }, { merge: true });
    }
    await this.audit.record({ action: 'wound_reopened', patientId, entityType: 'wound', entityId: woundId, metadata: { reason: text } }).catch(() => {});
  }

  getPatient(patientId: string): Observable<{ name: string; gender: string | null } | null> {
    const refDoc = doc(this.firestore, `patients/${patientId}`);
    return docData(refDoc).pipe(map((d: any) => d ? {
      name: d.name || d.displayName || 'Patient',
      gender: d.gender || d.demographics?.gender || d.sex || d.administrativeGender || d.birthSex || d.sexAtBirth || null,
    } : null));
  }

  get(patientId: string, assessmentId: string): Observable<MobileAssessment | undefined> {
    const refDoc = doc(this.firestore, `patients/${patientId}/woundAssessments/${assessmentId}`);
    return docData(refDoc).pipe(
      map((d: any) => d ? {
        id: assessmentId,
        woundId: d.woundId || null,
        episodeId: d.episodeId || null,
        type: d.describe?.type || d.type || 'Unknown',
        stage: d.describe?.stage || d.stage,
        location: d.describe?.location || d.location || 'Unknown',
        acquired: (d.describe?.acquired || d.acquired || '').toString().toLowerCase(),
        status: (d.progress?.status || d.status || 'unknown').toString().toLowerCase(),
        assessedAt: d.assessedAt?.toDate ? d.assessedAt.toDate()
          : d.createdAt?.toDate ? d.createdAt.toDate()
          : d.assessedAt ? new Date(d.assessedAt)
          : d.createdAt ? new Date(d.createdAt) : undefined,
        photoURL: d.photoURL || null,
        anatomy: normalizeWoundAnatomy(d.describe?.anatomy),
        woundLifecycleStatus: d.woundLifecycle?.status === 'archived' ? 'archived' : 'active',
        measurements: this.mobileMeasurements(d.measurements),
      } : undefined)
    );
  }

  getRaw(patientId: string, assessmentId: string): Observable<any | null> {
    const refDoc = doc(this.firestore, `patients/${patientId}/woundAssessments/${assessmentId}`);
    return docData(refDoc).pipe(map((d: any) => d ? { ...d, id: assessmentId } : null));
  }

  async recordProviderReview(patientId: string, assessmentId: string, note: string, decision: 'Concur' | 'Modified', attestation: boolean): Promise<void> {
    const actor = await this.clinicalIdentity.requireCurrentIdentity();
    if (![actor.role, ...actor.roles].map(normalizeFieldRole).some(r => ['np','provider','md','do','physician'].includes(r))) throw new Error('Provider role required.');
    if (!attestation || !note.trim() || !['Concur','Modified'].includes(decision)) throw new Error('Enter your clinical review and accept the attestation.');
    const assessmentRef = doc(this.firestore, `patients/${patientId}/woundAssessments/${assessmentId}`);
    await runTransaction(this.firestore, async tx => {
      const snap = await tx.get(assessmentRef);
      const d = snap.data();
      const patient = (await tx.get(doc(this.firestore, `patients/${patientId}`))).data();
      const patientOrg = patient?.['orgId'] || patient?.['orgID'];
      const evidenceOrg = d?.['orgId'] || d?.['orgID'] || d?.['authorIdentity']?.orgId || patientOrg;
      if (!d || patientOrg !== actor.orgId || evidenceOrg !== actor.orgId || (d['patientId'] && d['patientId'] !== patientId)) throw new Error('Assessment is unavailable in your organization.');
      if (d['providerReview']?.reviewed) throw new Error('Already reviewed. Use a separate clinical note for an additional review.');
      if (!d['locked'] || !(d['esign']?.signed === true || d['signed'] === true)) throw new Error('The assessment must be signed and locked before provider review.');
      tx.update(assessmentRef, {providerReview:{reviewed:true,reviewedAt:serverTimestamp(),reviewedByUid:actor.uid,
        reviewedByName:actor.displayName,providerNote:note.trim(),decision,attestationAccepted:true},updatedAt:serverTimestamp()});
    });
    // Do not report a committed clinical review as failed if auxiliary audit is unavailable.
    await this.audit.record({action:'wound_assessment_provider_reviewed',patientId,entityType:'woundAssessment',entityId:assessmentId}).catch(() => {});
  }

  async acceptEpisodeResponsibility(patientId: string, assessmentId: string): Promise<void> {
    const actor = await this.clinicalIdentity.requireCurrentIdentity({requireNpi:true});
    if (![actor.role, ...actor.roles].map(normalizeFieldRole).includes('np') || !/^\d{10}$/.test(actor.npi || '')) throw new Error('An NP with a valid NPI must accept episode responsibility.');
    const assessmentRef = doc(this.firestore, `patients/${patientId}/woundAssessments/${assessmentId}`);
    await runTransaction(this.firestore, async tx => {
      const assessment = (await tx.get(assessmentRef)).data();
      const patient = (await tx.get(doc(this.firestore, `patients/${patientId}`))).data();
      const patientOrg = patient?.['orgId'] || patient?.['orgID'];
      const evidenceOrg = assessment?.['orgId'] || assessment?.['orgID'] || assessment?.['authorIdentity']?.orgId || patientOrg;
      if (!assessment || patientOrg !== actor.orgId || evidenceOrg !== actor.orgId || !assessment['episodeId'] || (assessment['patientId'] && assessment['patientId'] !== patientId)) throw new Error('No eligible linked episode.');
      const episodeRef = doc(this.firestore, `patients/${patientId}/woundEpisodes/${assessment['episodeId']}`);
      const episode = (await tx.get(episodeRef)).data();
      if (!episode || (episode['orgId'] || episode['orgID']) !== actor.orgId || episode['patientId'] !== patientId ||
        episode['woundId'] !== (assessment['woundId'] || assessmentId) || episode['status'] === 'closed') throw new Error('Episode linkage or status is not eligible.');
      if (episode['providerOfRecordUid'] && episode['providerOfRecordUid'] !== actor.uid) throw new Error('Another provider is responsible. Reassignment requires the JADE episode editor.');
      if (episode['providerOfRecordUid'] === actor.uid && episode['providerOfRecordNpi'] === actor.npi && episode['providerOfRecordName'] === actor.displayName && episode['needsProviderAssignment'] === false) return;
      tx.update(episodeRef, {providerOfRecordUid:actor.uid,providerOfRecordName:actor.displayName,providerOfRecordNpi:actor.npi,
        episodeOwnerType:'np',needsProviderAssignment:false,updatedAt:serverTimestamp(),updatedBy:actor.uid,
        providerAssignmentHistory:arrayUnion({field:'providerOfRecordUid',previousUid:episode['providerOfRecordUid'] || null,
          previousName:episode['providerOfRecordName'] || null,newUid:actor.uid,newName:actor.displayName,
          changedByUid:actor.uid,changedByName:actor.displayName,changedAt:new Date(),reason:'Explicit NP acceptance from the linked wound assessment'})});
    });
  }

  async assessmentForVisit(patientId: string, woundId: string, link: ClinicalVisitLink): Promise<any | null> {
    const snap = await getDocs(collection(this.firestore, `patients/${patientId}/woundAssessments`));
    return snap.docs.map(s => ({...s.data(),id:s.id} as any))
      .filter(d => (d.woundId || d.id) === woundId && matchesClinicalVisitLink(d,link))
      .sort((a,b) => this.assessmentTimeMs(b) - this.assessmentTimeMs(a))[0] || null;
  }


  async getLatestRawForWound(patientId: string, woundId: string): Promise<any | null> {
    const colRef = collection(this.firestore, `patients/${patientId}/woundAssessments`);
    const snapshot = await getDocs(colRef);

    const candidates = snapshot.docs
      .map((snap) => ({ ...(snap.data() as any), id: snap.id }))
      .filter((data: any) => String(data?.woundId || data.id) === woundId)
      .sort((a: any, b: any) => this.assessmentTimeMs(b) - this.assessmentTimeMs(a));

    return candidates[0] ?? null;
  }

  private assessmentTimeMs(data: any): number {
    const raw = data?.assessedAt ?? data?.createdAt ?? data?.updatedAt ?? null;
    if (!raw) return 0;
    if (typeof raw?.toMillis === 'function') return raw.toMillis();
    if (typeof raw?.toDate === 'function') return raw.toDate().getTime();
    const date = raw instanceof Date ? raw : new Date(raw);
    return Number.isNaN(date.getTime()) ? 0 : date.getTime();
  }

  buildPayloadFromForm(formValue: any) {
    const now = new Date();
    return {
      describe: {
        type: formValue.type || '', stage: formValue.stage || '',
        location: formValue.location || '', acquired: formValue.acquired || '',
      },
      exudate: { type: formValue.exudateType || '', amount: formValue.exudateAmount || '', odor: formValue.exudateOdor || '' },
      measurements: { length: formValue.length || null, width: formValue.width || null, depth: formValue.depth || null },
      progress: { status: formValue.status || 'ongoing' },
      assessedAt: formValue.assessedAt ? new Date(formValue.assessedAt) : now,
      updatedAt: serverTimestamp(),
      createdAt: formValue.createdAt || serverTimestamp(),
    };
  }

  async uploadWoundPhoto(patientId: string, assessmentId: string, dataUrl: string, uploadedBy: string): Promise<string> {
    const path = `patients/${patientId}/documents/wounds/${assessmentId}.jpg`;
    const storageRef = ref(this.storage, path);
    await uploadString(storageRef, dataUrl, 'data_url', {
      contentType: 'image/jpeg',
      customMetadata: { patientId, uploadedBy },
    });
    return getDownloadURL(storageRef);
  }

  async create(patientId: string, data: any): Promise<string> {
    const colRef = collection(this.firestore, `patients/${patientId}/woundAssessments`);
    const payload = await this.withCanonicalAuthor(data);
    const created = await addDoc(colRef, payload);
    await this.audit.record({ action: 'wound_assessment_created', patientId, entityType: 'woundAssessment', entityId: created.id });
    return created.id;
  }

  newId(patientId: string): string {
    return doc(collection(this.firestore, `patients/${patientId}/woundAssessments`)).id;
  }

  async createWithId(
    patientId: string,
    id: string,
    data: any,
    fieldContext: FieldAssessmentContext = {}
  ): Promise<AssessmentVisitLinkResult> {
    const payload = await this.withCanonicalAuthor({
      ...data,
      appointmentId: fieldContext.appointmentId || null,
      fieldEncounterVisitId: fieldContext.fieldEncounterVisitId || null,
    });
    const identity = payload.authorIdentity;
    const batch = writeBatch(this.firestore);
    const assessmentRef = doc(this.firestore, `patients/${patientId}/woundAssessments/${id}`);
    const woundId = String(payload.woundId || id);
    const now = serverTimestamp();
    const clinicalStatus = clinicalStatusForProgress(payload.progress?.status);
    // A resolved wound is reopened first (recurrence); the rules refuse it too.
    if (!fieldContext.newWound && woundId !== id) {
      await this.assertWoundAcceptsReevaluation(patientId, woundId);
      const woundRef = doc(this.firestore, `patients/${patientId}/wounds/${woundId}`);
      if ((await getDoc(woundRef)).exists()) {
        // Keep the wound record in step, as JADE does: its clinicalStatus gates the next reevaluation.
        batch.set(woundRef, { clinicalStatus, latestAssessmentId: id, latestAssessedAt: payload.assessedAt ?? now, updatedAt: now }, { merge: true });
      }
    }
    // Carry billing attribution from the canonical encounter only; never infer clinical responsibility.
    let scheduledBilling: any = {};
    if (fieldContext.fieldEncounterVisitId) {
      const visit = (await getDoc(doc(this.firestore, `patients/${patientId}/woundVisits/${fieldContext.fieldEncounterVisitId}`))).data();
      if (visit && (visit['orgId'] || visit['orgID']) === identity.orgId && visit['billingProviderUid'] && /^\d{10}$/.test(visit['billingProviderNpi'] || '')) {
        scheduledBilling = {billingProviderUid:visit['billingProviderUid'],billingProviderName:visit['billingProviderName'] || null,billingProviderNpi:visit['billingProviderNpi']};
      }
    }

    let patient: any = null;
    let facilityId: string | null = null;
    if (fieldContext.newWound || fieldContext.fieldEncounterVisitId) {
      const patientSnap = await getDoc(doc(this.firestore, `patients/${patientId}`));
      if (!patientSnap.exists()) throw new Error('Patient not found.');
      patient = patientSnap.data() as any;
      facilityId = patient.facilityId ?? patient.primaryFacilityId ?? null;
    }

    const actor = {
      uid: identity.uid,
      displayName: identity.displayName,
      role: identity.role,
      credentials: identity.credentials ?? null,
      npi: identity.npi ?? null,
    };

    let episodeId: string | null = null;

    if (fieldContext.newWound) {
      // WoundAPP establishes the wound and its initial episode from actual
      // bedside findings. JADE never has to pre-create either record.
      const episodeRef = doc(collection(this.firestore, `patients/${patientId}/woundEpisodes`));
      episodeId = episodeRef.id;
      payload.episodeId = episodeId;

      batch.set(doc(this.firestore, `patients/${patientId}/wounds/${woundId}`), {
        orgId: identity.orgId,
        facilityId,
        patientId,
        label: payload.describe?.location || `Wound ${woundId.slice(0, 6)}`,
        type: payload.describe?.type || 'Other',
        stage: payload.describe?.stage || null,
        acquired: payload.describe?.acquired || null,
        location: payload.describe?.location || null,
        anatomy: payload.describe?.anatomy || null,
        clinicalStatus,
        firstAssessmentId: id,
        latestAssessmentId: id,
        latestAssessedAt: payload.assessedAt ?? now,
        activeEpisodeId: episodeId,
        workflow: {
          state: 'created',
          history: [{
            toState: 'created',
            fromState: null,
            // Firestore does not support serverTimestamp() inside arrays.
            occurredAt: new Date(),
            actor,
            comment: 'Wound established from WoundAPP field assessment.',
          }],
        },
        sourceOfTruth: 'woundapp',
        createdAt: now,
        updatedAt: now,
        createdBy: actor,
        updatedBy: actor,
      });

      batch.set(episodeRef, {
        orgId: identity.orgId,
        facilityId,
        patientId,
        woundId,
        episodeType: 'treatment',
        status: 'active',
        clinicalState: 'intake_pending',
        title: payload.describe?.location
          ? `${payload.describe.location} wound episode`
          : 'Field wound episode',
        primaryGoal: '',
        careVenue: facilityId ? 'facility' : 'home_health',
        assignedClinicianUid: identity.uid,
        assignedClinicianName: identity.displayName,
        episodeOwnerType: identity.role === 'np' ? 'np' : null,
        fieldOpenedByRole: identity.role,
        primaryRnUid: identity.role === 'nurse' ? identity.uid : null,
        primaryRnName: identity.role === 'nurse' ? identity.displayName : null,
        providerOfRecordUid: identity.role === 'np' ? identity.uid : null,
        providerOfRecordName: identity.role === 'np' ? identity.displayName : null,
        providerOfRecordNpi: identity.role === 'np' ? identity.npi : null,
        billingProviderUid: identity.role === 'np' ? identity.uid : null,
        billingProviderName: identity.role === 'np' ? identity.displayName : null,
        billingProviderNpi: identity.role === 'np' ? identity.npi : null,
        ...scheduledBilling,
        needsProviderAssignment: identity.role !== 'np',
        // The episode starts on the day of the first assessment (local date), not on the
        // UTC date of the save (an evening or offline save gave the wrong day).
        startDate: localIsoDate(payload.assessedAt),
        notes: 'Created from WoundAPP first field assessment.',
        sourceOfTruth: 'woundapp',
        appointmentId: fieldContext.appointmentId || null,
        fieldEncounterVisitId: fieldContext.fieldEncounterVisitId || null,
        createdAt: now,
        updatedAt: now,
        createdBy: identity.uid,
        updatedBy: identity.uid,
      });
    } else if (fieldContext.fieldEncounterVisitId) {
      // Re-evaluations inherit the active episode for the wound when one is
      // already established. Missing provider assignment remains an explicit
      // JADE office blocker; WoundAPP never guesses it.
      const woundSnap = await getDoc(doc(this.firestore, `patients/${patientId}/wounds/${woundId}`));
      episodeId = woundSnap.exists()
        ? ((woundSnap.data() as any).activeEpisodeId ?? null)
        : null;
      if (episodeId) payload.episodeId = episodeId;
    }

    if (fieldContext.fieldEncounterVisitId) {
      const fieldVisitId = fieldContext.fieldEncounterVisitId;
      const fieldVisitRef = doc(this.firestore, `patients/${patientId}/woundVisits/${fieldVisitId}`);
      const fieldVisitSnap = await getDoc(fieldVisitRef);
      if (!fieldVisitSnap.exists()) {
        throw new Error('The active field encounter is missing. Return to the scheduled visit before saving this assessment.');
      }

      const fieldVisit = fieldVisitSnap.data() as any;
      const appointmentId = fieldContext.appointmentId || fieldVisit.appointmentId || null;
      const existingWoundId = String(fieldVisit.woundId || '').trim();
      const legacySingleWound =
        fieldVisit.visitScope === 'single_wound' && !!existingWoundId;

      let clinicalVisitId = fieldVisitId;

      if (!legacySingleWound) {
        // Contract v1: one Scheduler appointment == one physical patient visit.
        // Every wound assessment in this encounter links back to the same
        // deterministic Schedule/EVV visit. Wounds and episodes remain
        // wound-specific; the physical visit itself stays wound-neutral.
        batch.update(fieldVisitRef, {
          visitScope: 'patient_visit',
          woundId: null,
          episodeId: null,
          assessmentIds: arrayUnion(id),
          woundIds: arrayUnion(woundId),
          fieldWoundIds: arrayUnion(woundId),
          ...(episodeId ? { fieldEpisodeIds: arrayUnion(episodeId) } : {}),
          updatedAt: now,
          updatedBy: identity.uid,
        });
      } else if (existingWoundId === woundId) {
        // Transitional compatibility only. Visits already promoted to the
        // historical single_wound shape stay readable and are never rewritten
        // into the new patient_visit contract.
        batch.update(fieldVisitRef, {
          assessmentIds: arrayUnion(id),
          fieldWoundIds: arrayUnion(woundId),
          ...(episodeId ? { fieldEpisodeIds: arrayUnion(episodeId) } : {}),
          updatedAt: now,
          updatedBy: identity.uid,
        });
      } else {
        // Transitional compatibility for an already-started legacy encounter.
        // New patient_visit encounters never enter this branch and therefore
        // never generate per-wound child visits.
        clinicalVisitId = `${fieldVisitId}__${woundId}`;
        const childRef = doc(this.firestore, `patients/${patientId}/woundVisits/${clinicalVisitId}`);
        const childSnap = await getDoc(childRef);

        const childPatch: any = {
          orgId: identity.orgId,
          facilityId: fieldVisit.facilityId ?? facilityId,
          patientId,
          woundId,
          visitScope: 'single_wound',
          episodeId,
          appointmentId,
          visitType: fieldVisit.visitType || 'routine',
          status: fieldVisit.status === 'completed' ? 'completed' : 'planned',
          scheduledFor: fieldVisit.scheduledFor ?? now,
          clinicianUid: fieldVisit.clinicianUid ?? identity.uid,
          clinicianName: fieldVisit.clinicianName ?? identity.displayName,
          clinicianRole: fieldVisit.clinicianRole ?? identity.role,
          executionAuthority: 'woundapp',
          fieldEvidenceVisitId: fieldVisitId,
          fieldVisitState:
            fieldVisit.fieldVisitState === 'completed' || fieldVisit.checkOut
              ? 'completed'
              : 'on_site',
          officeDocumentationState:
            fieldVisit.fieldVisitState === 'completed' || fieldVisit.checkOut
              ? 'pending_office_documentation'
              : 'field_in_progress',
          performedByUid: fieldVisit.performedByUid ?? identity.uid,
          performedByName: fieldVisit.performedByName ?? identity.displayName,
          performedByRole: fieldVisit.performedByRole ?? identity.role,
          assessmentIds: childSnap.exists()
            ? arrayUnion(id)
            : [id],
          updatedAt: now,
          updatedBy: identity.uid,
        };

        if (!childSnap.exists()) {
          childPatch.createdAt = now;
          childPatch.createdBy = identity.uid;
        }

        batch.set(childRef, childPatch, { merge: true });
        batch.update(fieldVisitRef, {
          fieldWoundIds: arrayUnion(woundId),
          fieldWoundVisitIds: arrayUnion(clinicalVisitId),
          ...(episodeId ? { fieldEpisodeIds: arrayUnion(episodeId) } : {}),
          updatedAt: now,
          updatedBy: identity.uid,
        });
      }

      payload.visitId = clinicalVisitId;
      payload.woundVisitId = clinicalVisitId;
      payload.fieldEncounterVisitId = fieldVisitId;
      payload.appointmentId = appointmentId;
      if (episodeId) payload.episodeId = episodeId;
    }

    batch.set(assessmentRef, payload);
    await batch.commit();
    // The clinical batch has committed. A separate audit transport failure must
    // not tell the clinician that the assessment itself was not saved.
    try {
      await this.audit.record({
        action: 'wound_assessment_created',
        patientId,
        entityType: 'woundAssessment',
        entityId: id,
        metadata: {
          appointmentId: fieldContext.appointmentId || null,
          fieldEncounterVisitId: fieldContext.fieldEncounterVisitId || null,
          visitId: payload.visitId || null,
          woundId,
        },
      });
    } catch (auditError) {
      console.error('[AssessmentsService] Assessment committed; audit recording failed', auditError);
    }

    return {
      assessmentId: id,
      visitId: (payload.visitId as string | null | undefined) ?? null,
      appointmentId: (payload.appointmentId as string | null | undefined) ?? fieldContext.appointmentId ?? null,
      fieldEncounterVisitId: (payload.fieldEncounterVisitId as string | null | undefined) ?? fieldContext.fieldEncounterVisitId ?? null,
      woundId,
      episodeId: (payload.episodeId as string | null | undefined) ?? episodeId ?? null,
    };
  }

  async update(patientId: string, id: string, data: any): Promise<void> {
    const refDoc = doc(this.firestore, `patients/${patientId}/woundAssessments/${id}`);
    await updateDoc(refDoc, data);
    // Editing the wound's latest assessment can resolve (or un-resolve) it: keep the
    // wound record's clinicalStatus in step, as JADE does.
    const status = data?.progress?.status ?? data?.['progress.status'];
    if (status) {
      try {
        const saved = (await getDoc(refDoc)).data() as any;
        const woundRef = doc(this.firestore, `patients/${patientId}/wounds/${saved?.woundId || id}`);
        const wound = await getDoc(woundRef);
        if (wound.exists() && ((wound.data() as any).latestAssessmentId ?? saved?.woundId ?? id) === id) {
          await updateDoc(woundRef, { clinicalStatus: clinicalStatusForProgress(status), updatedAt: serverTimestamp() });
        }
      } catch (error) {
        console.warn('[AssessmentsService] wound clinical status not synced', error);
      }
    }
    // Same boundary as createWithId: the edit has committed, so an audit
    // transport failure must not tell the clinician it was not saved.
    try {
      await this.audit.record({ action: 'wound_assessment_updated', patientId, entityType: 'woundAssessment', entityId: id });
    } catch (auditError) {
      console.error('[AssessmentsService] Assessment updated; audit recording failed', auditError);
    }
  }

  async updateWoundAnatomy(
    patientId: string,
    assessmentId: string,
    woundId: string,
    anatomy: WoundAnatomyPosition,
  ): Promise<void> {
    const assessmentRef = doc(this.firestore, `patients/${patientId}/woundAssessments/${assessmentId}`);
    const woundRef = doc(this.firestore, `patients/${patientId}/wounds/${woundId}`);
    const woundSnap = await getDoc(woundRef);
    const batch = writeBatch(this.firestore);
    batch.update(assessmentRef, {
      'describe.anatomy': anatomy,
      'describe.location': anatomy.label,
      updatedAt: serverTimestamp(),
    });
    if (woundSnap.exists()) {
      batch.update(woundRef, { anatomy, location: anatomy.label, label: anatomy.label, updatedAt: serverTimestamp() });
    }
    await batch.commit();
    await this.audit.record({
      action: 'wound_anatomy_repositioned', patientId, entityType: 'wound', entityId: woundId,
      metadata: { assessmentId, anatomicalZoneId: anatomy.id, view: anatomy.view },
    }).catch(() => {});
  }

  async setWoundArchived(
    patientId: string,
    assessmentId: string,
    woundId: string,
    archived: boolean,
  ): Promise<void> {
    const actor = await this.clinicalIdentity.requireCurrentIdentity();
    const updatedBy = {
      uid: actor.uid,
      displayName: actor.displayName,
      role: actor.role,
      credentials: actor.credentials ?? null,
      npi: actor.npi ?? null,
    };
    const assessmentRef = doc(this.firestore, `patients/${patientId}/woundAssessments/${assessmentId}`);
    const woundRef = doc(this.firestore, `patients/${patientId}/wounds/${woundId}`);
    const woundSnap = await getDoc(woundRef);
    const now = serverTimestamp();
    const lifecycle = archived
      ? { status: 'archived', archivedAt: now, archivedByUid: actor.uid, reopenedAt: null, reopenedByUid: null }
      : { status: 'active', archivedAt: null, archivedByUid: null, reopenedAt: now, reopenedByUid: actor.uid };
    const batch = writeBatch(this.firestore);
    batch.update(assessmentRef, { woundLifecycle: lifecycle, updatedAt: now });
    if (woundSnap.exists()) {
      batch.update(woundRef, {
        lifecycleStatus: lifecycle.status,
        active: !archived,
        lifecycle,
        updatedAt: now,
        updatedBy,
      });
    }
    await batch.commit();
    await this.audit.record({
      action: archived ? 'wound_archived' : 'wound_reactivated',
      patientId,
      entityType: 'wound',
      entityId: woundId,
      metadata: { assessmentId },
    }).catch(() => {});
  }

  listForWound(patientId: string, woundId: string): Observable<MobileAssessment[]> {
    return this.listForPatient(patientId).pipe(
      map(list => (list || []).filter(a => (a.woundId || a.id) === woundId))
    );
  }

  private mobileMeasurements(value: any): MobileAssessment['measurements'] {
    const numberOrNull = (raw: unknown): number | null => {
      if (raw === null || raw === undefined || raw === '') return null;
      const parsed = Number(raw);
      return Number.isFinite(parsed) ? parsed : null;
    };
    return {
      length: numberOrNull(value?.length),
      width: numberOrNull(value?.width),
      depth: numberOrNull(value?.depth),
      area: numberOrNull(value?.area),
      volume: numberOrNull(value?.volume),
    };
  }

  private async withCanonicalAuthor(data: any): Promise<any> {
    const identity = await this.clinicalIdentity.requireCurrentIdentity();
    return {
      ...data,
      createdBy: identity.uid,
      createdByUid: identity.uid,
      createdByName: identity.displayName,
      authorIdentity: identity,
    };
  }
}
