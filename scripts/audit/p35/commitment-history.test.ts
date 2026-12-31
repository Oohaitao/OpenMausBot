import {expect,it} from "vitest";
import {historicalAction} from "./commitment-history.ts";

it.runIf(process.env.OMB_L4_AUDIT_DB && process.env.GBRAIN_INTERNAL_READ_ONLY==="true")(
  "confirms the lead's actual prior condition, proposal, risk check and separate hold under the legacy protocol",()=>{
    expect(historicalAction()).toMatchObject({prior:"hold",atSignal:"wait",then:"propose",parallel:"hold",
      shownBefore:true,validGate:true,uniqueReply:true,precheck:true,actionTerms:true,firstVersion:1,
      matchingReceipts:4,ownerAuthored:false,observedPositions:[false,true],realDispatchInReplay:false});
  });
