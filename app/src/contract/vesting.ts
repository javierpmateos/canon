// Adaptador de Linear Vesting (ContractsLibrary de IOG/AlwaysTrue).
//
// A diferencia del gift card, acá el contrato NO lo escribimos nosotros: viene
// auditable y con spec en @contracts-library/meshjs. Solo le pasamos el
// contexto de la sesión (UTxOs, colateral, hora de la cadena, slots).

import { deserializeAddress, serializeData } from "@meshsdk/core";
import type { UTxO } from "@meshsdk/common";
import {
  cancelParts,
  claimParts,
  lockParts,
  slotStart,
  vestedQuantity,
  vestingDatumToData,
  vestingScriptAddress,
  type VestingDatum,
} from "@contracts-library/meshjs";
import { payerOf, type Session } from "../chain/session";

/** Lo que guardamos de cada plan (el datum es inmutable: identifica al plan). */
export type VestingRecord = {
  id: string; // hash de la tx de lock
  label: string;
  createdAt: number;
  datum: {
    beneficiary: string; // pkh
    locker: string; // pkh
    total: string; // lovelace
    startTime: number;
    endTime: number;
    recoveryTime: number;
  };
};

export type PlanState = {
  utxo?: UTxO; // UTxO vivo del plan (cambia en cada reclamo parcial)
  locked: bigint; // lovelace que siguen en el contrato
  gone: boolean; // ya no hay UTxO: reclamado completo o cancelado
};

const key = (s: Session) => `vesting:${s.mode}`;

export function loadPlans(s: Session): VestingRecord[] {
  try {
    return JSON.parse(localStorage.getItem(key(s)) ?? "[]");
  } catch {
    return [];
  }
}

export function savePlans(s: Session, plans: VestingRecord[]) {
  try {
    localStorage.setItem(key(s), JSON.stringify(plans));
  } catch {
    /* noop */
  }
}

export function toDatum(r: VestingRecord["datum"]): VestingDatum {
  return {
    beneficiary: { kind: "key", hash: r.beneficiary },
    locker: { kind: "key", hash: r.locker },
    vesting: [{ policyId: "", assetName: "", total: BigInt(r.total) }],
    startTime: r.startTime,
    endTime: r.endTime,
    recoveryTime: r.recoveryTime,
  };
}

export const vested = (r: VestingRecord["datum"], now: number) =>
  vestedQuantity(BigInt(r.total), r.startTime, r.endTime, now);

export const pkh = (addr: string) => deserializeAddress(addr).pubKeyHash;

/**
 * En ContractsLibrary 0.1.0 el claim armaba un resto que el validador
 * rechazaba (calculaba con ms y el validador usa el inicio del slot). Lo
 * encontramos con el test diferencial (app/security/vesting-fuzz.ts); la 0.2.0
 * lo corrige: el builder redondea `validFrom` HACIA ARRIBA al slot. Igual
 * pasamos el inicio de un slot, que es lo que recomienda su README.
 */
async function validFrom(s: Session) {
  return slotStart(s.builder(), await s.chainNowMs());
}

export function vestingContract(s: Session) {
  const scriptAddress = vestingScriptAddress(s.networkId);
  const payer = () => payerOf(s);

  return {
    scriptAddress,

    async buildLock(beneficiaryAddress: string, lovelace: bigint, minutes: number): Promise<{ tx: string; datum: VestingRecord["datum"] }> {
      const start = await s.chainNowMs();
      const d: VestingRecord["datum"] = {
        beneficiary: pkh(beneficiaryAddress),
        locker: pkh(s.address),
        total: lovelace.toString(),
        startTime: start,
        endTime: start + minutes * 60_000,
        recoveryTime: start + 2 * minutes * 60_000,
      };
      const built = await s.builder().build(lockParts({ datum: toDatum(d), networkId: s.networkId }), { payer: payer() });
      return { tx: built.tx, datum: d };
    },

    /** Busca el UTxO vivo del plan: el que lleva exactamente su datum. */
    async state(r: VestingRecord): Promise<PlanState> {
      const cbor = serializeData(vestingDatumToData(toDatum(r.datum)));
      const here: UTxO[] = await s.provider.fetchAddressUTxOs(scriptAddress).catch(() => [] as UTxO[]);
      const utxo = here.find((u) => u.output.plutusData === cbor);
      const locked = BigInt(utxo?.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");
      return { utxo, locked, gone: !utxo };
    },

    async buildClaim(r: VestingRecord, utxo: UTxO): Promise<string> {
      const parts = claimParts({ vestingUtxo: utxo, datum: toDatum(r.datum), validFrom: await validFrom(s) });
      return (await s.builder().build(parts, { payer: payer() })).tx;
    },

    async buildCancel(r: VestingRecord, utxo: UTxO): Promise<string> {
      // El validador exige validFrom ESTRICTAMENTE mayor a recoveryTime.
      const from = Math.max(await validFrom(s), r.datum.recoveryTime + 1);
      const parts = cancelParts({ vestingUtxo: utxo, datum: toDatum(r.datum), validFrom: from });
      return (await s.builder().build(parts, { payer: payer() })).tx;
    },
  };
}
