import {store} from "../p36/site.ts";
import {clock} from "./clock.ts";
import {registration,registrationPath,check,practice,grid} from "./practice.ts";

const h=clock("practice_host.py");
try{
  if(process.argv[2]==="register")store(registrationPath,await registration(h));
  else{
    const {proof}=await practice(h,await check(h),grid.days[0]!,1,[]);
    console.log("First day sealed",proof.minutes,proof.count);
  }
}finally{await h.close();}
