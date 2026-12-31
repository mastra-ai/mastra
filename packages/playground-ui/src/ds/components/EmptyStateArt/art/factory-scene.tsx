import type { SceneProps } from './scene-style';
import './factory-scene.css';

export function FactoryScene({ id }: SceneProps) {
  return (
    <>
      <defs>
        <pattern id={`${id}-gh`} patternUnits="userSpaceOnUse" width="1.8" height="1.8" patternTransform="rotate(-30)">
          <line x1="0" y1="0" x2="0" y2="1.8" stroke="var(--detail)" strokeOpacity=".42" strokeWidth=".34" />
        </pattern>
        <radialGradient id={`${id}-gg0`} gradientUnits="userSpaceOnUse" cx="-27.5" cy="23.7" r="181.3">
          <stop offset=".2" stopColor="#fff" />
          <stop offset=".9" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <mask id={`${id}-gm0`} maskUnits="userSpaceOnUse" x="-400" y="-400" width="800" height="800">
          <rect x="-400" y="-400" width="800" height="800" fill={`url(#${id}-gg0)`} />
        </mask>
      </defs>
      <g className="ground">
        <path
          mask={`url(#${id}-gm0)`}
          d="M-177.8,39.8C-174.4,34 -150.1,23.6 -136.2,15.4C-122.3,7.3 -107.6,-2 -94.6,-9.1C-81.6,-16.2 -70.5,-21.3 -58.4,-27.3C-46.3,-33.4 -28.7,-42.6 -22.1,-45.4C-15.5,-48.3 -19.9,-44.8 -18.8,-44.4C-17.7,-44.1 -25.2,-48.2 -15.5,-43.4C-5.8,-38.7 21.2,-25 39.4,-15.9C57.7,-6.7 80.3,2.9 94.1,11.7C107.8,20.4 112.6,28.4 121.9,36.7C131.2,45.1 148.4,56 149.8,61.8C151.1,67.6 136.7,68.4 130.1,71.7C123.6,74.9 133.6,81.3 110.5,81.5C87.3,81.7 31,75.8 -8.8,72.8C-48.6,69.8 -107.9,65.1 -128.4,63.4C-148.9,61.6 -130.6,62.7 -131.7,62.4C-132.8,62 -130.8,63.3 -134.9,61.4C-139,59.4 -149.2,54.2 -156.3,50.6C-163.5,47 -181.1,45.7 -177.8,39.8Z"
          fill={`url(#${id}-gh)`}
        />
      </g>
      <path
        d="M-88.4,-55.4Q-88.4,-57.6 -86.4,-58.6L-24.1,-89.8Q-22.1,-90.7 -20.1,-89.8L79.4,-40Q81.3,-39 81.3,-36.8L81.3,7.5Q81.3,9.7 79.4,10.7L17,41.9Q15,42.9 13.1,41.9L-86.4,-7.9Q-88.4,-8.8 -88.4,-11Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-81.3,-15.7Q-81.3,-14.1 -79.9,-13.3L-45.6,3.8Q-44.2,4.5 -44.2,2.9L-44.2,-20.1Q-44.2,-21.7 -45.6,-22.5L-79.9,-39.6Q-81.3,-40.3 -81.3,-38.7Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M59.2,10.4Q59.2,12 57.8,12.7L27.1,28.1Q25.6,28.8 25.6,27.2L25.6,4.2Q25.6,2.6 27.1,1.9L57.8,-13.5Q59.2,-14.2 59.2,-12.6Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-32.7,0.3L-7.1,13.1M-32.7,-9.7L-7.1,3.1"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-88.4,-94.1Q-88.4,-96.3 -86.4,-97.3L-24.1,-128.5Q-22.1,-129.5 -20.9,-127.7L8.5,-84.2Q9.7,-82.3 10.2,-80.2L11,-76.1Q11.5,-73.9 9.5,-73L-52.8,-41.8Q-54.8,-40.8 -56.8,-41.8L-86.4,-56.6Q-88.4,-57.6 -88.4,-59.8Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-87.5,-93.4L-57.5,-48.4L8,-81.1"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-53.9,-76.9Q-53.9,-79.1 -52,-80.1L10.4,-111.3Q12.4,-112.3 13.6,-110.4L43,-66.9Q44.2,-65.1 44.7,-62.9L45.5,-58.9Q46,-56.7 44,-55.7L-18.4,-24.5Q-20.3,-23.6 -22.3,-24.5L-52,-39.4Q-53.9,-40.4 -53.9,-42.6Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-53,-76.2L-23,-31.1L42.4,-63.8"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M42.4,-108.7Q42.4,-110.9 44.4,-111.9L54.6,-117Q56.6,-118 58.5,-117L68.8,-111.9Q70.7,-110.9 70.7,-108.7L70.7,-45.6Q70.7,-43.4 68.8,-42.5L58.5,-37.4Q56.6,-36.4 54.6,-37.4L44.4,-42.5Q42.4,-43.4 42.4,-45.6Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M38.9,-112.5Q38.9,-114.7 40.9,-115.7L54.6,-122.6Q56.6,-123.5 58.5,-122.6L72.3,-115.7Q74.3,-114.7 74.3,-112.5L74.3,-108.1Q74.3,-105.9 72.3,-105L58.5,-98.1Q56.6,-97.1 54.6,-98.1L40.9,-105Q38.9,-105.9 38.9,-108.1Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M40.7,-113.8L54.8,-106.7Q56.6,-105.9 58.3,-106.7L72.5,-113.8"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-19.4,-59.7Q-19.4,-61.9 -17.5,-62.8L44.9,-94Q46.9,-95 48.1,-93.2L77.4,-49.7Q78.7,-47.9 79.1,-45.7L80,-41.6Q80.4,-39.5 78.5,-38.5L16.1,-7.3Q14.1,-6.3 12.2,-7.3L-17.5,-22.1Q-19.4,-23.1 -19.4,-25.3Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-18.6,-58.9L11.5,-13.9L76.9,-46.6"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-171.5,33.2Q-171.5,31 -169.5,30L-83.3,-13.1Q-81.3,-14.1 -79.4,-13.1L-46.2,3.5Q-44.2,4.5 -44.2,6.7L-44.2,11.1Q-44.2,13.3 -46.2,14.2L-132.4,57.4Q-134.4,58.3 -136.3,57.4L-169.5,40.8Q-171.5,39.8 -171.5,37.6Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-169.7,31.9L-136.1,48.7Q-134.4,49.6 -132.6,48.7L-46,5.4"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M25.6,31Q25.6,28.8 27.6,27.8L57.3,13Q59.2,12 61.2,13L135.1,49.9Q137,50.9 137,53.1L137,57.5Q137,59.7 135.1,60.7L105.4,75.5Q103.4,76.5 101.5,75.5L27.6,38.6Q25.6,37.6 25.6,35.4Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M27.4,29.7L101.7,66.8Q103.4,67.7 105.2,66.8L135.3,51.8"
        fill="none"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <g className="okonly">
        <clipPath id={`${id}-fa-in`}>
          <path d="M-178.6,-6.7L-81.3,-55.3L-44.2,-36.7L-44.2,13.3L-141.4,61.9L-178.6,43.3Z" />
        </clipPath>
        <g clipPath={`url(#${id}-fa-in)`}>
          <g className="fx fx-fa-in0">
            <g className="acc">
              <path
                d="M-166.2,29.4Q-166.2,28.2 -165.1,27.6L-142.5,16.3Q-141.4,15.8 -140.4,16.3L-112.5,30.3Q-111.4,30.8 -111.4,32L-111.4,33.4Q-111.4,34.6 -112.5,35.1L-135.1,46.4Q-136.1,46.9 -137.2,46.4L-165.1,32.5Q-166.2,31.9 -166.2,30.7Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-143.2,22L-125.5,30.8M-148.5,24.6L-130.8,33.5"
                fill="none"
                stroke="var(--detail)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          </g>
          <g className="fx fx-fa-in1">
            <g className="acc">
              <path
                d="M-166.2,29.4Q-166.2,28.2 -165.1,27.6L-142.5,16.3Q-141.4,15.8 -140.4,16.3L-112.5,30.3Q-111.4,30.8 -111.4,32L-111.4,33.4Q-111.4,34.6 -112.5,35.1L-135.1,46.4Q-136.1,46.9 -137.2,46.4L-165.1,32.5Q-166.2,31.9 -166.2,30.7Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-143.2,22L-125.5,30.8M-148.5,24.6L-130.8,33.5"
                fill="none"
                stroke="var(--detail)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          </g>
        </g>
        <clipPath id={`${id}-fa-out`}>
          <path d="M25.6,-12.4L59.2,-29.2L141.4,11.9L141.4,61.9L107.8,78.7L25.6,37.6Z" />
        </clipPath>
        <g clipPath={`url(#${id}-fa-out)`}>
          <g className="fx fx-fa-out0">
            <g className="acc">
              <path
                d="M-6.2,4.8Q-6.2,3.6 -5.1,3.1L22.8,-10.9Q23.9,-11.4 24.9,-10.9L47.5,0.5Q48.6,1 48.6,2.2L48.6,7.3Q48.6,8.5 47.5,9L19.6,23Q18.6,23.5 17.5,23L-5.1,11.7Q-6.2,11.1 -6.2,9.9Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M22.1,-5.2L34.5,1M16.8,-2.5L29.2,3.6"
                fill="none"
                stroke="var(--detail)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          </g>
          <g className="fx fx-fa-out1">
            <g className="acc">
              <path
                d="M-6.2,4.8Q-6.2,3.6 -5.1,3.1L22.8,-10.9Q23.9,-11.4 24.9,-10.9L47.5,0.5Q48.6,1 48.6,2.2L48.6,7.3Q48.6,8.5 47.5,9L19.6,23Q18.6,23.5 17.5,23L-5.1,11.7Q-6.2,11.1 -6.2,9.9Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M22.1,-5.2L34.5,1M16.8,-2.5L29.2,3.6"
                fill="none"
                stroke="var(--detail)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          </g>
        </g>
      </g>
      <g className="fail">
        <clipPath id={`${id}-fa-jam-c`}>
          <path d="M-178.6,-6.7L-81.3,-55.3L-44.2,-36.7L-44.2,13.3L-141.4,61.9L-178.6,43.3Z" />
        </clipPath>
        <g clipPath={`url(#${id}-fa-jam-c)`}>
          <g className="fx fx-fa-jam">
            <g className="acc">
              <path
                d="M-166.2,29.4Q-166.2,28.2 -165.1,27.6L-142.5,16.3Q-141.4,15.8 -140.4,16.3L-112.5,30.3Q-111.4,30.8 -111.4,32L-111.4,33.4Q-111.4,34.6 -112.5,35.1L-135.1,46.4Q-136.1,46.9 -137.2,46.4L-165.1,32.5Q-166.2,31.9 -166.2,30.7Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-143.2,22L-125.5,30.8M-148.5,24.6L-130.8,33.5"
                fill="none"
                stroke="var(--detail)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          </g>
        </g>
        <g className="fx fx-fa-hit">
          <g className="acc">
            <path
              d="M-61.1,-12L-57.7,-11.5M-62.4,-10.3L-58.6,-6.3M-64.6,-9.6L-64.7,-6.7M-66.8,-10.4L-70.8,-6.6M-68,-12.2L-71.5,-11.8M-67.5,-14.2L-72.6,-16.9M-65.6,-15.5L-66.8,-18.3M-63.3,-15.4L-61.1,-20.2M-61.5,-14.1L-58.4,-15.5"
              fill="none"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
        <g className="fx fx-fa-smoke0">
          <circle
            cx="55.2"
            cy="-115.4"
            r="3"
            fill="none"
            stroke="var(--smoke)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        </g>
        <g className="fx fx-fa-smoke1">
          <circle
            cx="57.5"
            cy="-116.6"
            r="3"
            fill="none"
            stroke="var(--smoke)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        </g>
        <g className="fx fx-fa-smoke2">
          <circle
            cx="59.8"
            cy="-117.9"
            r="3"
            fill="none"
            stroke="var(--smoke)"
            strokeWidth="1"
            strokeLinejoin="round"
            strokeLinecap="round"
            vectorEffect="non-scaling-stroke"
          />
        </g>
      </g>
    </>
  );
}
