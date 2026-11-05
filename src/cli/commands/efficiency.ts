import { refreshEfficiency, readEfficiency } from '../../lib/deliveries/efficiency';
import { hasFlag,argValue } from '../args';
export async function run(argv:string[]){
 if((argv[0]??'status')==='status'){const s=readEfficiency();console.log(JSON.stringify({generated_at:s?.generated_at??null,configuration:s?.configuration,facts:s?.facts.length??0}));return 0;}
 if(!['refresh','worker'].includes(argv[0]))throw new Error('efficiency status|refresh|worker [--once]');
 let stop=false;process.on('SIGTERM',()=>{stop=true;});process.on('SIGINT',()=>{stop=true;});
 do{try{const s=refreshEfficiency(undefined,argValue(argv,'--configuration')??undefined);console.log(JSON.stringify({generated_at:s.generated_at,facts:s.facts.length}));}catch(e){console.error(e instanceof Error?e.message:'Summary failed');if(argv[0]==='refresh'||hasFlag(argv,'--once'))return 1;}
 if(argv[0]==='refresh'||hasFlag(argv,'--once'))break;
 for(let i=0;i<60&&!stop;i++)await new Promise(r=>setTimeout(r,1000));
 }while(!stop);return 0;
}
