import { memo } from "react";

export const MarketSkyline = memo(function MarketSkyline() {
    return <svg className="market-sky" viewBox="0 0 640 240" preserveAspectRatio="xMaxYMid slice" aria-hidden="true" shapeRendering="crispEdges">
        <defs>
            <linearGradient id="evening" x2="0" y2="1">
                <stop stopColor="#221455"/><stop offset=".46" stopColor="#723eb6"/><stop offset=".77" stopColor="#f87587"/><stop offset="1" stopColor="#ffba72"/>
            </linearGradient>
            <linearGradient id="sun" x2="0" y2="1"><stop stopColor="#ffedac"/><stop offset="1" stopColor="#ff875d"/></linearGradient>
            <pattern id="office" width="10" height="10" patternUnits="userSpaceOnUse"><path fill="#9d71e2" d="M1 1h5v5H1z"/></pattern>
            <pattern id="copper" width="14" height="9" patternUnits="userSpaceOnUse"><path fill="#ff9562" d="M2 2h7v4H2z"/></pattern>
        </defs>
        <rect width="640" height="240" fill="url(#evening)"/>
        {Array.from({length:56},(_,i) => <rect key={i} x={(81*i*i+79*i+23)%637} y={(i*63+3)%108} width={i%8 ? 2 : 3} height={i%8 ? 2 : 3} fill="#f3d9ff" opacity={0.3+(i%6)/10}/>)}
        <g shapeRendering="auto">
            <circle cx="346" cy="117" r="95" fill="#ffb267" opacity=".08"/>
            <circle cx="346" cy="117" r="80" fill="#ffb267" opacity=".15"/>
            <circle cx="346" cy="117" r="67" fill="url(#sun)"/>
        </g>
        <path fill="#ff796a" d="M278 105h136v2H278zM277 115h138v3H277zM277 127h138v5H277zM280 141h132v7H280z"/>
        <path fill="#fbb0d6" opacity=".7" d="M53 75h62v-6h36v-6h23v5h33v7h50v4H53zM200 100h47v-6h18v-4h52v5h17v6h30v3H200zM489 68h36v-5h34v-6h28v6h29v5h24v4H489z"/>
        <path fill="#9c519e" d="m0 125 82-35 111 42 70-17 84 39 139-45 75 28 79-47v150H0z"/>
        <path fill="#58348d" d="m0 158 109-24 34 8 89-11 104 48 147-48 21 5 78-22 58 16v110H0z"/>
        {Array.from({ length: 28 }, (_,i)=>{
            const h=13+Math.floor((i*47)%92*(.44+Math.abs(i-14)/15));
            return <g key={i} transform={`translate(${i*24} ${190-h})`}>
                <rect width="26" height={h} fill={i%3 ? "#42246e" : "#65308b"}/>
                <rect x="3" y="5" width="18" height={h-7} fill="url(#office)" opacity={i%4 ? .35 : .72}/>
                {i%4===0 && <path d="M6 0v-7h4v-12h2v12h4v7" fill="#42246e"/>}
            </g>;
        })}
        <path fill="#22163e" d="M0 180h54v-45h43v19h38v-11h42v-38h34v34h28v24h30v16h46v10h44v-18h22v-33h33v12h110v-18h25v-27h41v28h22v-21h28v128H0z"/>
        <path fill="url(#office)" d="M184 111h23v68h-23zm-42 38h23v21h-23zm243-7h18v28h-18zm166-31h34v74h-34zm69 10h20v71h-20z"/>
        <path fill="#231740" d="M412 195V89h14V69h12V51h21V10h3v41h22v18h12v20h14v106z"/>
        <rect className="sky-beacon" x="457" y="7" width="7" height="6" fill="#ffd7a3"/>
        <path fill="#9157ef" d="M438 51h46v4h-42v14h-4zM426 69h70v4h-66v16h-4zM412 89h98v4h-94v93h-4z"/>
        <path fill="#573491" d="M486 74h10v15h-10zm9 19h15v93h-15zM446 56h32v8h-32zM426 138h60v44h-60z"/>
        <path fill="url(#copper)" d="M424 141h62v42h-62zM439 76h43v8h-43z"/>
        <path fill="#ff865b" d="M450 98h16l8 8v8h-8v-8h-16v8h-8v-8zM450 114h16v8h-16zM442 122h8v8h-8zm24 0h8v8h-8z"/>
        <path fill="#150e2c" d="M0 191h40v-13h75v-19h39v17h36v-22h40v34h64v10h89v-12h51v-17h69v-23h47v19h34v-31h39v14h17v92H0z"/>
        <path fill="url(#copper)" opacity=".8" d="M191 158h35v35h-35zm314-7h42v34h-42zm84-11h29v41h-29zm-148 32h53v20h-53z"/>
        <path fill="#8554ba" d="M0 200h640v3H0zM40 219h190v3H40zm254-9h40v4h-40zm120 12h70v3h-70zm110-9h87v3h-87z"/>
        <path fill="#f78470" d="M206 205h48v3h-48zm62 14h68v3h-68zm46 12h39v3h-39zm28-25h42v4h-42zm86 4h60v4h-60zm26 19h59v3h-59zm125-5h29v4h-29z"/>
    </svg>;
});
