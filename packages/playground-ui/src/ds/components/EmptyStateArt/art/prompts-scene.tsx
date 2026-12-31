import type { SceneProps } from './scene-style';
import './prompts-scene.css';

export function PromptsScene({ id }: SceneProps) {
  return (
    <>
      <defs>
        <pattern id={`${id}-gh`} patternUnits="userSpaceOnUse" width="1.8" height="1.8" patternTransform="rotate(-30)">
          <line x1="0" y1="0" x2="0" y2="1.8" stroke="var(--detail)" strokeOpacity=".42" strokeWidth=".34" />
        </pattern>
        <radialGradient id={`${id}-gg0`} gradientUnits="userSpaceOnUse" cx="6.2" cy="14.6" r="42.2">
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
          d="M-29.2,11.4C-30.3,8.4 -19.7,6.5 -14.9,4.1C-10,1.6 -3.3,-2.3 -0.3,-3.4C2.7,-4.4 1.9,-2.7 3,-2.4C4.2,-2.1 2.3,-3.4 6.4,-1.4C10.5,0.5 20.6,5.7 27.6,9.2C34.5,12.8 47.1,16.8 48.1,19.7C49.1,22.7 38.6,24.6 33.7,27.1C28.9,29.6 22.1,33.5 19.1,34.5C16.2,35.6 16.9,33.9 15.8,33.6C14.7,33.2 16.6,34.5 12.5,32.6C8.4,30.7 -1.7,25.5 -8.7,21.9C-15.7,18.4 -28.2,14.4 -29.2,11.4Z"
          fill={`url(#${id}-gh)`}
        />
      </g>
      <path
        d="M2,-21.5Q0,-22.5 0.4,-24.7L6.7,-54.8Q7.1,-57 7.7,-57L7.8,-57Q8.4,-57 10.4,-56L41.8,-40.3Q43.8,-39.3 43.4,-37.2L37.1,-7Q36.7,-4.9 36.1,-4.8L36,-4.8Q35.4,-4.8 33.4,-5.8Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M4,-20.5Q4,-20.6 4,-20.7L4,-20.7Q4,-20.8 4,-20.8L4,-20.9Q4,-20.9 4,-21L4,-21Q4.1,-21.1 4.1,-21.2L4.1,-21.2Q4.1,-21.3 4.1,-21.4L4.1,-21.4Q4.2,-21.5 4.2,-21.6L4.2,-21.6Q4.3,-21.7 4.3,-21.8L4.3,-21.8Q4.4,-21.9 4.4,-21.9L4.4,-21.9Q4.5,-22 4.5,-22.1L4.5,-22.1Q4.6,-22.1 4.6,-22.2L4.6,-22.2Q4.7,-22.3 4.8,-22.3L4.8,-22.3Q4.8,-22.4 4.9,-22.4L4.9,-22.4Q5,-22.4 5,-22.5L5,-22.5Q5.1,-22.5 5.1,-22.5L5.1,-22.5Q5.2,-22.5 5.3,-22.5L5.3,-22.5Q5.3,-22.5 5.4,-22.5L5.4,-22.5Q5.4,-22.5 5.5,-22.5L5.5,-22.5Q5.5,-22.4 7.1,-21.6L7.5,-21.5Q9.1,-20.7 9.1,-20.6L9.1,-20.6Q9.2,-20.6 9.2,-20.6L9.2,-20.6Q9.3,-20.5 9.3,-20.5L9.3,-20.4Q9.3,-20.4 9.4,-20.3L9.4,-20.3Q9.4,-20.3 9.4,-20.2L9.4,-20.2Q9.4,-20.1 9.4,-20L9.4,-20Q9.5,-19.9 9.5,-19.9L9.5,-19.9Q9.5,-19.8 9.5,-19.7L9.5,-19.7Q9.5,-19.6 9.4,-19.5L9.4,-19.5Q9.4,-19.4 9.4,-19.3L9.4,-19.3Q9.4,-19.2 9.4,-19.1L9.4,-19.1Q9.3,-19 9.3,-18.9L9.3,-18.9Q9.3,-18.8 9.2,-18.8L9.2,-18.7Q9.2,-18.7 9.1,-18.6L9.1,-18.6Q9.1,-18.5 9,-18.4L9,-18.4Q9,-18.3 8.9,-18.3L8.9,-18.3Q8.9,-18.2 8.8,-18.1L8.8,-18.1Q8.7,-18.1 8.7,-18L8.7,-18Q8.6,-18 8.6,-18L8.5,-17.9Q8.5,-17.9 8.4,-17.9L8.4,-17.9Q8.4,-17.9 8.3,-17.8L8.3,-17.8Q8.2,-17.8 8.2,-17.8L8.2,-17.8Q8.1,-17.8 8.1,-17.8L8.1,-17.8Q8,-17.9 8,-17.9L7.9,-17.9Q7.9,-17.9 6.3,-18.7L6,-18.9Q4.4,-19.7 4.3,-19.7L4.3,-19.7Q4.3,-19.7 4.2,-19.8L4.2,-19.8Q4.2,-19.8 4.1,-19.9L4.1,-19.9Q4.1,-19.9 4.1,-20L4.1,-20Q4.1,-20.1 4,-20.1L4,-20.2Q4,-20.2 4,-20.3L4,-20.3Q4,-20.4 4,-20.5Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M7.5,-18.8L7.5,-19L7.5,-19.2L7.6,-19.4L7.6,-19.6L7.7,-19.7L7.8,-19.9L7.9,-20.1L8,-20.2L8.1,-20.4L8.2,-20.5L8.4,-20.6L8.5,-20.7L8.6,-20.7L8.7,-20.7L8.9,-20.7L9,-20.7L9.1,-20.7L9.2,-20.6L9.3,-20.5L9.3,-20.4L9.4,-20.3L9.4,-20.1L9.5,-19.9L9.5,-19.8L9.5,-19.6L9.4,-19.4L9.4,-19.2L9.3,-19L9.3,-18.8L9.2,-18.7L9.1,-18.5L9,-18.3L8.9,-18.2L8.7,-18.1L8.6,-18L8.5,-17.9L8.4,-17.9L8.2,-17.8L8.1,-17.8L8,-17.9L7.9,-17.9L7.8,-18L7.7,-18.1L7.6,-18.2L7.6,-18.3L7.5,-18.5L7.5,-18.6Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M27,-9Q27,-9.1 27,-9.2L27,-9.2Q27,-9.3 27,-9.3L27,-9.4Q27,-9.4 27,-9.5L27,-9.6Q27,-9.6 27.1,-9.7L27.1,-9.7Q27.1,-9.8 27.1,-9.9L27.1,-9.9Q27.2,-10 27.2,-10.1L27.2,-10.1Q27.2,-10.2 27.3,-10.3L27.3,-10.3Q27.3,-10.4 27.4,-10.4L27.4,-10.4Q27.4,-10.5 27.5,-10.6L27.5,-10.6Q27.6,-10.6 27.6,-10.7L27.6,-10.7Q27.7,-10.8 27.7,-10.8L27.8,-10.8Q27.8,-10.9 27.9,-10.9L27.9,-10.9Q27.9,-10.9 28,-11L28,-11Q28.1,-11 28.1,-11L28.1,-11Q28.2,-11 28.2,-11L28.3,-11Q28.3,-11 28.4,-11L28.4,-11Q28.4,-11 28.5,-11L28.5,-11Q28.5,-11 30.1,-10.1L30.5,-10Q32.1,-9.2 32.1,-9.1L32.1,-9.1Q32.2,-9.1 32.2,-9.1L32.2,-9.1Q32.2,-9 32.3,-9L32.3,-9Q32.3,-8.9 32.3,-8.8L32.3,-8.8Q32.4,-8.8 32.4,-8.7L32.4,-8.7Q32.4,-8.6 32.4,-8.5L32.4,-8.5Q32.4,-8.5 32.4,-8.4L32.4,-8.4Q32.4,-8.3 32.4,-8.2L32.4,-8.2Q32.4,-8.1 32.4,-8L32.4,-8Q32.4,-7.9 32.4,-7.8L32.4,-7.8Q32.4,-7.7 32.3,-7.6L32.3,-7.6Q32.3,-7.5 32.3,-7.4L32.3,-7.4Q32.2,-7.3 32.2,-7.3L32.2,-7.2Q32.2,-7.2 32.1,-7.1L32.1,-7.1Q32.1,-7 32,-6.9L32,-6.9Q32,-6.8 31.9,-6.8L31.9,-6.8Q31.8,-6.7 31.8,-6.7L31.8,-6.6Q31.7,-6.6 31.7,-6.5L31.7,-6.5Q31.6,-6.5 31.5,-6.5L31.5,-6.5Q31.5,-6.4 31.4,-6.4L31.4,-6.4Q31.3,-6.4 31.3,-6.4L31.3,-6.4Q31.2,-6.3 31.2,-6.3L31.2,-6.3Q31.1,-6.3 31,-6.3L31,-6.4Q31,-6.4 30.9,-6.4L30.9,-6.4Q30.9,-6.4 29.3,-7.2L28.9,-7.4Q27.3,-8.2 27.3,-8.2L27.3,-8.2Q27.2,-8.2 27.2,-8.3L27.2,-8.3Q27.2,-8.3 27.1,-8.4L27.1,-8.4Q27.1,-8.5 27.1,-8.5L27.1,-8.5Q27,-8.6 27,-8.7L27,-8.7Q27,-8.7 27,-8.8L27,-8.8Q27,-8.9 27,-9Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M30.5,-7.3L30.5,-7.5L30.5,-7.7L30.6,-7.9L30.6,-8.1L30.7,-8.2L30.8,-8.4L30.9,-8.6L31,-8.7L31.1,-8.9L31.2,-9L31.3,-9.1L31.5,-9.2L31.6,-9.2L31.7,-9.2L31.8,-9.3L32,-9.2L32.1,-9.2L32.2,-9.1L32.2,-9L32.3,-8.9L32.4,-8.8L32.4,-8.6L32.4,-8.5L32.4,-8.3L32.4,-8.1L32.4,-7.9L32.4,-7.7L32.3,-7.5L32.2,-7.3L32.2,-7.2L32.1,-7L32,-6.8L31.8,-6.7L31.7,-6.6L31.6,-6.5L31.5,-6.4L31.3,-6.4L31.2,-6.3L31.1,-6.3L31,-6.4L30.9,-6.4L30.8,-6.5L30.7,-6.6L30.6,-6.7L30.6,-6.8L30.5,-7L30.5,-7.1Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-2,0.9A2 1 0 0 1 2,0.9L2,2.7A2 1 0 0 1 -2,2.7Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="0"
        cy="0.9"
        rx="2"
        ry="1"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-19.7,9.7A2 1 0 0 1 -15.7,9.7L-15.7,11.5A2 1 0 0 1 -19.7,11.5Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="-17.7"
        cy="9.7"
        rx="2"
        ry="1"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M28.1,15.9A2 1 0 0 1 32.1,15.9L32.1,17.7A2 1 0 0 1 28.1,17.7Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="30.1"
        cy="15.9"
        rx="2"
        ry="1"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M10.4,24.8A2 1 0 0 1 14.4,24.8L14.4,26.5A2 1 0 0 1 10.4,26.5Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="12.4"
        cy="24.8"
        rx="2"
        ry="1"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-23,-8.8Q-23,-11 -21,-12L-2,-21.5Q0,-22.5 2,-21.5L33.4,-5.8Q35.4,-4.8 35.4,-2.6L35.4,13.7Q35.4,15.9 33.4,16.9L14.3,26.4Q12.4,27.4 10.4,26.4L-21,10.7Q-23,9.7 -23,7.5Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-21.6,-7.1L11,9.2"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M33.9,-0.9L13.8,9.2"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-11.9,8.5Q-11.9,10.1 -10.5,10.9L-0.1,16.1Q1.3,16.8 1.3,15.2L1.3,9.6Q1.3,8 -0.1,7.3L-10.5,2.1Q-11.9,1.4 -11.9,3Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-10.6,7.6Q-10.6,9.2 -9.2,9.9L-1.4,13.8Q0,14.5 0,12.9L0,10.6Q0,9 -1.4,8.3L-9.2,4.4Q-10.6,3.7 -10.6,5.3Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-8.8,7.3L-2.7,10.4"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <circle cx="-11.1" cy="6.2" r="0.45" fill="var(--line)" />
      <circle cx="0.5" cy="12" r="0.45" fill="var(--line)" />
      <path
        d="M-7.9,-0.3Q-7.9,-0.9 -7.5,-1.1L-7.4,-1.1Q-7.1,-1.3 -6.5,-1L-4.1,0.2Q-3.5,0.5 -3.5,1.1L-3.5,3.6Q-3.5,4.2 -3.9,4.4L-4,4.4Q-4.3,4.6 -4.9,4.3L-7.3,3.1Q-7.9,2.8 -7.9,2.2Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M1.4,-20Q0,-20.7 -1.4,-20L-18,-11.7Q-19.4,-11 -18,-10.3L10.9,4.2Q12.4,4.9 13.8,4.2L30.4,-4.1Q31.8,-4.8 30.4,-5.5Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <clipPath id={`${id}-pc-in0`}>
        <path d="M-19.4,-111L0,-120.7L31.8,-104.8L31.8,-4.8L12.4,4.9L-19.4,-11Z" />
      </clipPath>
      <g clipPath={`url(#${id}-pc-in0)`}>
        <path
          d="M-14.1,-18.3Q-14.1,-18.9 -13.6,-19.1L1.2,-26.6Q1.8,-26.8 2,-26.7L2.1,-26.7Q2.4,-26.5 2.4,-25.9L2.4,0.4Q2.4,1 1.9,1.2L-13,8.7Q-13.5,8.9 -13.8,8.8L-13.9,8.8Q-14.1,8.6 -14.1,8Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M-5.3,-25.7Q-5.3,-26.3 -4.8,-26.6L-0.5,-28.7Q0,-28.9 0.3,-28.8L0.3,-28.8Q0.6,-28.6 0.6,-28L0.6,-26.2Q0.6,-25.6 0.1,-25.4L-4.1,-23.3Q-4.7,-23 -5,-23.1L-5,-23.2Q-5.3,-23.3 -5.3,-23.9Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M-0.3,-21.4L-10.9,-16.1M-0.3,-18.3L-8.2,-14.3"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <clipPath id={`${id}-pc-in1`}>
        <path d="M-19.4,-111L0,-120.7L31.8,-104.8L31.8,-4.8L12.4,4.9L-19.4,-11Z" />
      </clipPath>
      <g clipPath={`url(#${id}-pc-in1)`}>
        <path
          d="M-8.8,-15.6Q-8.8,-16.2 -8.3,-16.5L6.5,-23.9Q7.1,-24.2 7.4,-24L7.4,-24Q7.7,-23.9 7.7,-23.3L7.7,3Q7.7,3.6 7.2,3.9L-7.7,11.3Q-8.2,11.6 -8.5,11.4L-8.6,11.4Q-8.8,11.3 -8.8,10.7Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M-7.1,-19.5Q-7.1,-20.1 -6.5,-20.4L-2.3,-22.5Q-1.8,-22.8 -1.5,-22.6L-1.4,-22.6Q-1.1,-22.4 -1.1,-21.8L-1.1,-20Q-1.1,-19.4 -1.7,-19.2L-5.9,-17.1Q-6.5,-16.8 -6.7,-16.9L-6.8,-17Q-7.1,-17.1 -7.1,-17.7Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M5,-18.8L-5.6,-13.5M5,-15.7L-2.9,-11.7"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <clipPath id={`${id}-pc-in2`}>
        <path d="M-19.4,-111L0,-120.7L31.8,-104.8L31.8,-4.8L12.4,4.9L-19.4,-11Z" />
      </clipPath>
      <g clipPath={`url(#${id}-pc-in2)`}>
        <g className="fail">
          <g className="fx fx-pc-jam">
            <g className="acc">
              <path
                d="M-3.5,-13Q-3.5,-13.6 -3,-13.8L11.8,-21.3Q12.4,-21.5 12.7,-21.4L12.7,-21.4Q13,-21.2 13,-20.6L13,5.7Q13,6.3 12.5,6.6L-2.4,14Q-2.9,14.2 -3.2,14.1L-3.3,14.1Q-3.5,13.9 -3.5,13.3Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M3.5,-19.5Q3.5,-20.1 4.1,-20.4L8.3,-22.5Q8.8,-22.8 9.1,-22.6L9.2,-22.6Q9.5,-22.4 9.5,-21.8L9.5,-20Q9.5,-19.4 8.9,-19.2L4.7,-17.1Q4.2,-16.8 3.9,-16.9L3.8,-17Q3.5,-17.1 3.5,-17.7Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M10.3,-16.1L-0.3,-10.8M10.3,-13L2.4,-9"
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
        <g className="okonly">
          <g className="fx fx-pc-rise">
            <g className="acc">
              <path
                d="M-3.5,-13Q-3.5,-13.6 -3,-13.8L11.8,-21.3Q12.4,-21.5 12.7,-21.4L12.7,-21.4Q13,-21.2 13,-20.6L13,5.7Q13,6.3 12.5,6.6L-2.4,14Q-2.9,14.2 -3.2,14.1L-3.3,14.1Q-3.5,13.9 -3.5,13.3Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M3.5,-19.5Q3.5,-20.1 4.1,-20.4L8.3,-22.5Q8.8,-22.8 9.1,-22.6L9.2,-22.6Q9.5,-22.4 9.5,-21.8L9.5,-20Q9.5,-19.4 8.9,-19.2L4.7,-17.1Q4.2,-16.8 3.9,-16.9L3.8,-17Q3.5,-17.1 3.5,-17.7Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M10.3,-16.1L-0.3,-10.8M10.3,-13L2.4,-9"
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
      <clipPath id={`${id}-pc-in3`}>
        <path d="M-19.4,-111L0,-120.7L31.8,-104.8L31.8,-4.8L12.4,4.9L-19.4,-11Z" />
      </clipPath>
      <g clipPath={`url(#${id}-pc-in3)`}>
        <path
          d="M1.8,-10.3Q1.8,-10.9 2.3,-11.2L17.1,-18.6Q17.7,-18.9 18,-18.7L18,-18.7Q18.3,-18.6 18.3,-18L18.3,8.3Q18.3,8.9 17.8,9.2L2.9,16.6Q2.4,16.9 2.1,16.8L2,16.7Q1.8,16.6 1.8,16Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M1.8,-13.3Q1.8,-13.9 2.3,-14.2L6.5,-16.3Q7.1,-16.6 7.4,-16.4L7.4,-16.4Q7.7,-16.3 7.7,-15.7L7.7,-13.9Q7.7,-13.3 7.2,-13L2.9,-10.9Q2.4,-10.6 2.1,-10.7L2,-10.8Q1.8,-10.9 1.8,-11.5Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M15.6,-13.5L5,-8.2M15.6,-10.4L7.7,-6.4"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <clipPath id={`${id}-pc-in4`}>
        <path d="M-19.4,-111L0,-120.7L31.8,-104.8L31.8,-4.8L12.4,4.9L-19.4,-11Z" />
      </clipPath>
      <g clipPath={`url(#${id}-pc-in4)`}>
        <path
          d="M7.1,-7.7Q7.1,-8.3 7.6,-8.5L22.4,-16Q23,-16.2 23.3,-16.1L23.3,-16.1Q23.6,-15.9 23.6,-15.3L23.6,11Q23.6,11.6 23.1,11.9L8.2,19.3Q7.7,19.5 7.4,19.4L7.4,19.4Q7.1,19.2 7.1,18.6Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M12.4,-13.3Q12.4,-13.9 12.9,-14.2L17.1,-16.3Q17.7,-16.6 18,-16.4L18,-16.4Q18.3,-16.3 18.3,-15.7L18.3,-13.9Q18.3,-13.3 17.8,-13L13.5,-10.9Q13,-10.6 12.7,-10.7L12.7,-10.8Q12.4,-10.9 12.4,-11.5Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M21,-10.8L10.3,-5.5M21,-7.7L13,-3.7"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <g className="okonly">
        <g className="fx fx-pc-out">
          <g className="acc">
            <path
              d="M-3.5,-13Q-3.5,-13.6 -3,-13.8L11.8,-21.3Q12.4,-21.5 12.7,-21.4L12.7,-21.4Q13,-21.2 13,-20.6L13,5.7Q13,6.3 12.5,6.6L-2.4,14Q-2.9,14.2 -3.2,14.1L-3.3,14.1Q-3.5,13.9 -3.5,13.3Z"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M3.5,-19.5Q3.5,-20.1 4.1,-20.4L8.3,-22.5Q8.8,-22.8 9.1,-22.6L9.2,-22.6Q9.5,-22.4 9.5,-21.8L9.5,-20Q9.5,-19.4 8.9,-19.2L4.7,-17.1Q4.2,-16.8 3.9,-16.9L3.8,-17Q3.5,-17.1 3.5,-17.7Z"
              fill="var(--face)"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
            <path
              d="M10.3,-16.1L-0.3,-10.8M10.3,-13L2.4,-9"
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
      <g className="fail">
        <g className="fx fx-pc-hit">
          <g className="acc">
            <path
              d="M0.8,-5L4.2,-4.4M-0.5,-3.3L3.3,0.7M-2.7,-2.6L-2.8,0.3M-5,-3.4L-8.9,0.4M-6.1,-5.2L-9.6,-4.7M-5.6,-7.2L-10.8,-9.8M-3.8,-8.5L-4.9,-11.3M-1.4,-8.4L0.8,-13.1M0.4,-7.1L3.5,-8.5"
              fill="none"
              stroke="var(--line)"
              strokeWidth="1"
              strokeLinejoin="round"
              strokeLinecap="round"
              vectorEffect="non-scaling-stroke"
            />
          </g>
        </g>
      </g>
    </>
  );
}
