import type { SceneProps } from './scene-style';
import './skills-scene.css';

export function SkillsScene({ id }: SceneProps) {
  return (
    <>
      <defs>
        <pattern id={`${id}-gh`} patternUnits="userSpaceOnUse" width="1.8" height="1.8" patternTransform="rotate(-30)">
          <line x1="0" y1="0" x2="0" y2="1.8" stroke="var(--detail)" strokeOpacity=".42" strokeWidth=".34" />
        </pattern>
        <radialGradient id={`${id}-gg0`} gradientUnits="userSpaceOnUse" cx="9.7" cy="14.6" r="42.5">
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
          d="M-25.7,9.6C-27.3,6.7 -17.3,5.3 -13.1,3.2C-8.9,1 -3,-2.4 -0.3,-3.3C2.3,-4.2 1.9,-2.7 3,-2.4C4.1,-2 1.9,-3.5 6.3,-1.4C10.7,0.7 21.8,6.3 29.3,10.1C36.9,13.9 50,18.6 51.6,21.5C53.3,24.5 43.3,25.8 39,28C34.8,30.1 29,33.6 26.3,34.5C23.6,35.4 24.1,33.8 23,33.5C21.9,33.2 24.1,34.6 19.7,32.6C15.3,30.5 4.2,24.9 -3.4,21.1C-11,17.2 -24.1,12.6 -25.7,9.6Z"
          fill={`url(#${id}-gh)`}
        />
      </g>
      <path
        d="M-1,1.3A1.9 0.9 0 0 1 2.8,1.3L2.8,3.1A1.9 0.9 0 0 1 -1,3.1Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="0.9"
        cy="1.3"
        rx="1.9"
        ry="0.9"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-15.2,8.4A1.9 0.9 0 0 1 -11.4,8.4L-11.4,10.2A1.9 0.9 0 0 1 -15.2,10.2Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="-13.3"
        cy="8.4"
        rx="1.9"
        ry="0.9"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M30.8,17.3A1.9 0.9 0 0 1 34.6,17.3L34.6,19A1.9 0.9 0 0 1 30.8,19Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="32.7"
        cy="17.3"
        rx="1.9"
        ry="0.9"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M16.7,24.3A1.9 0.9 0 0 1 20.5,24.3L20.5,26.1A1.9 0.9 0 0 1 16.7,26.1Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <ellipse
        cx="18.6"
        cy="24.3"
        rx="1.9"
        ry="0.9"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-19.4,-6.8Q-19.4,-9 -17.5,-10L-2,-17.8Q0,-18.8 2,-17.8L36.9,-0.3Q38.9,0.7 38.9,2.9L38.9,15.5Q38.9,17.7 36.9,18.7L21.4,26.4Q19.4,27.4 17.5,26.4L-17.5,9Q-19.4,8 -19.4,5.8Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-18,-4.6L18,13.5"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M37.5,5.2L20.9,13.5"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-12.2,-2.8Q-12.2,-3.4 -11.9,-3.6L-11.8,-3.6Q-11.5,-3.8 -11,-3.5L-8.5,-2.3Q-8,-2 -8,-1.4L-8,3.6Q-8,4.2 -8.3,4.4L-8.3,4.4Q-8.7,4.6 -9.2,4.3L-11.7,3.1Q-12.2,2.8 -12.2,2.2Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <circle cx="-10.4" cy="-0.8" r="0.4" fill="var(--line)" />
      <path
        d="M7.2,6.9Q7.2,6.3 7.6,6.1L7.6,6.1Q8,5.9 8.5,6.2L11,7.4Q11.5,7.7 11.5,8.3L11.5,13.3Q11.5,13.9 11.2,14.1L11.1,14.1Q10.8,14.3 10.2,14L7.8,12.8Q7.2,12.5 7.2,11.9Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <circle cx="9" cy="8.9" r="0.4" fill="var(--line)" />
      <path
        d="M-4.4,10.6Q-4.4,12.2 -3,13L3,15.9Q4.4,16.7 4.4,15.1L4.4,13.3Q4.4,11.7 3,10.9L-3,8Q-4.4,7.2 -4.4,8.8Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-2.7,10.6L2.7,13.3"
        fill="none"
        stroke="var(--detail)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M1.4,-16.3Q0,-17 -1.4,-16.3L-14.5,-9.7Q-15.9,-9 -14.5,-8.3L18,7.9Q19.4,8.7 20.9,7.9L33.9,1.4Q35.4,0.7 33.9,0Z"
        fill="var(--hole)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M-16.2,-8.9Q-16.8,-9.2 -16.2,-11.3L-12.1,-24.4Q-11.5,-26.5 -9.5,-27.5L-8.2,-28.2Q-6.2,-29.1 -5.5,-28.8L-5.4,-28.8Q-4.8,-28.4 -3.9,-26.4L-0.4,-18.5Q0.5,-16.5 -1.4,-15.5L-13.4,-9.5Q-15.4,-8.5 -16,-8.8Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <clipPath id={`${id}-tb-in`}>
        <path d="M-15.9,-109L0,-117L35.4,-99.3L35.4,0.7L19.4,8.7L-15.9,-9Z" />
      </clipPath>
      <g clipPath={`url(#${id}-tb-in)`}>
        <path
          d="M20.9,-16.4A1.6 0.8 0 0 1 24.1,-16.4L24.1,11.1A1.6 0.8 0 0 1 20.9,11.1Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <ellipse
          cx="22.5"
          cy="-16.4"
          rx="1.6"
          ry="0.8"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M20.9,-7.6A1.6 0.8 0 0 0 24.1,-7.6"
          fill="none"
          stroke="var(--detail)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M15.6,-20.9Q15.6,-21.9 17.1,-22.7L17.4,-22.8Q18.9,-23.6 20.6,-23.7L21,-23.7Q22.7,-23.7 22.7,-21.5L22.7,-20.4Q22.7,-18.2 21,-17.3L20.6,-17.2Q18.8,-16.3 17.3,-17.8L17,-18.1Q15.6,-19.7 15.6,-20.7Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M18.8,-21.1Q18.8,-21.8 19.5,-22.1L22.1,-23.4Q22.7,-23.7 23.3,-23.4L26.9,-21.6Q27.5,-21.3 27.5,-20.6L27.5,-16.5Q27.5,-15.8 26.9,-15.5L24.2,-14.2Q23.6,-13.9 23,-14.2L19.5,-16Q18.8,-16.3 18.8,-17Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M23.7,-16.5Q23.7,-16.7 23.7,-16.8L23.7,-16.9Q23.7,-17 23.7,-17.2L23.7,-17.2Q23.8,-17.4 23.8,-17.6L23.8,-17.6Q23.8,-17.8 23.9,-17.9L23.9,-18Q23.9,-18.1 24,-18.3L24,-18.3Q24.1,-18.5 24.1,-18.6L24.2,-18.7Q24.2,-18.8 24.3,-19L24.3,-19Q24.4,-19.1 24.5,-19.3L24.5,-19.3Q24.6,-19.4 24.7,-19.5L24.7,-19.6Q24.8,-19.7 24.9,-19.8L25,-19.8Q25.1,-19.9 25.2,-20L25.2,-20Q25.3,-20.1 25.4,-20.2L25.4,-20.2Q25.5,-20.2 25.7,-20.3L25.7,-20.3Q25.8,-20.3 25.9,-20.4L25.9,-20.4Q26,-20.4 26.1,-20.4L26.2,-20.4Q26.3,-20.4 26.4,-20.4L26.4,-20.4Q26.5,-20.4 26.6,-20.3L26.6,-20.3Q26.7,-20.3 27.4,-19.9L27.5,-19.8Q28.3,-19.5 28.4,-19.4L28.4,-19.4Q28.5,-19.3 28.5,-19.3L28.5,-19.2Q28.6,-19.2 28.7,-19.1L28.7,-19Q28.7,-18.9 28.8,-18.8L28.8,-18.8Q28.9,-18.7 28.9,-18.6L28.9,-18.5Q28.9,-18.4 29,-18.3L29,-18.2Q29,-18.1 29,-17.9L29,-17.9Q29,-17.7 29,-17.6L29,-17.6Q29,-17.4 29,-17.2L29,-17.2Q28.9,-17 28.9,-16.9L28.9,-16.8Q28.9,-16.7 28.8,-16.5L28.8,-16.5Q28.7,-16.3 28.7,-16.1L28.7,-16.1Q28.6,-16 28.5,-15.8L28.5,-15.8Q28.5,-15.6 28.4,-15.5L28.4,-15.4Q28.3,-15.3 28.2,-15.2L28.2,-15.1Q28.1,-15 28,-14.9L27.9,-14.9Q27.8,-14.7 27.7,-14.6L27.7,-14.6Q27.6,-14.5 27.5,-14.4L27.5,-14.4Q27.4,-14.3 27.3,-14.3L27.2,-14.3Q27.1,-14.2 27,-14.1L27,-14.1Q26.9,-14.1 26.8,-14.1L26.8,-14.1Q26.7,-14 26.6,-14L26.5,-14Q26.4,-14 26.3,-14.1L26.3,-14.1Q26.2,-14.1 26.1,-14.1L26.1,-14.1Q26,-14.2 25.3,-14.5L25.1,-14.6Q24.4,-15 24.3,-15L24.3,-15Q24.2,-15.1 24.2,-15.2L24.1,-15.2Q24.1,-15.3 24,-15.4L24,-15.4Q23.9,-15.5 23.9,-15.6L23.9,-15.6Q23.8,-15.8 23.8,-15.9L23.8,-15.9Q23.8,-16 23.7,-16.2L23.7,-16.2Q23.7,-16.4 23.7,-16.5Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
        <path
          d="M25.3,-15.9L25.3,-16.2L25.3,-16.6L25.4,-17L25.5,-17.3L25.7,-17.7L25.8,-18L26,-18.3L26.2,-18.6L26.4,-18.9L26.7,-19.1L26.9,-19.3L27.1,-19.4L27.4,-19.5L27.6,-19.6L27.8,-19.6L28.1,-19.6L28.3,-19.5L28.5,-19.3L28.6,-19.2L28.7,-18.9L28.9,-18.7L28.9,-18.4L29,-18.1L29,-17.7L29,-17.4L28.9,-17L28.9,-16.7L28.7,-16.3L28.6,-16L28.5,-15.6L28.3,-15.3L28.1,-15L27.8,-14.7L27.6,-14.5L27.4,-14.3L27.1,-14.2L26.9,-14.1L26.7,-14L26.4,-14L26.2,-14.1L26,-14.2L25.8,-14.3L25.7,-14.5L25.5,-14.7L25.4,-15L25.3,-15.2L25.3,-15.6Z"
          fill="var(--face)"
          stroke="var(--line)"
          strokeWidth="1"
          strokeLinejoin="round"
          strokeLinecap="round"
          vectorEffect="non-scaling-stroke"
        />
      </g>
      <path
        d="M-8.6,-23.5Q-8.6,-23.6 -8.6,-23.7L-8.6,-23.7Q-8.6,-23.8 -8.6,-23.9L-8.6,-23.9Q-8.5,-24 -8.5,-24.1L-8.5,-24.1Q-8.5,-24.2 -8.5,-24.2L-8.5,-24.3Q-8.4,-24.3 -8.4,-24.4L-8.4,-24.4Q-8.4,-24.5 -8.3,-24.6L-8.3,-24.6Q-8.3,-24.7 -8.2,-24.8L-8.2,-24.8Q-8.2,-24.9 -8.1,-24.9L-8.1,-25Q-8.1,-25 -8,-25.1L-8,-25.1Q-8,-25.2 -7.9,-25.2L-7.9,-25.2Q-7.9,-25.3 -7.8,-25.3L-7.8,-25.3Q-7.7,-25.4 -7.7,-25.4L-7.7,-25.4Q-7.6,-25.5 -7.5,-25.5L-7.5,-25.5Q-7.5,-25.5 -7.4,-25.5L-7.4,-25.5Q-7.4,-25.5 -7.3,-25.5L-7.3,-25.5Q-7.2,-25.5 -7.2,-25.5L-7.2,-25.5Q-7.1,-25.5 -7.1,-25.5L-7.1,-25.5Q-7,-25.5 -5,-24.5L25.7,-9.1Q27.6,-8.1 27.7,-8.1L27.7,-8.1Q27.7,-8.1 27.8,-8L27.8,-8Q27.8,-8 27.9,-7.9L27.9,-7.9Q27.9,-7.9 27.9,-7.8L27.9,-7.8Q27.9,-7.7 28,-7.7L28,-7.6Q28,-7.6 28,-7.5L28,-7.5Q28,-7.4 28,-7.3L28,-7.3Q28,-7.2 28,-7.2L28,-7.1Q28,-7.1 28,-7L28,-7Q28,-6.9 28,-6.8L28,-6.8Q27.9,-6.7 27.9,-6.6L27.9,-6.6Q27.9,-6.5 27.9,-6.4L27.9,-6.4Q27.8,-6.3 27.8,-6.2L27.8,-6.2Q27.7,-6.1 27.7,-6L27.7,-6Q27.6,-6 27.6,-5.9L27.6,-5.9Q27.5,-5.8 27.5,-5.7L27.5,-5.7Q27.4,-5.7 27.4,-5.6L27.4,-5.6Q27.3,-5.5 27.2,-5.5L27.2,-5.5Q27.2,-5.5 27.1,-5.4L27.1,-5.4Q27.1,-5.4 27,-5.4L27,-5.3Q26.9,-5.3 26.9,-5.3L26.9,-5.3Q26.8,-5.3 26.7,-5.3L26.7,-5.3Q26.7,-5.3 26.6,-5.3L26.6,-5.3Q26.6,-5.3 26.5,-5.3L26.5,-5.3Q26.5,-5.4 24.5,-6.3L-6.2,-21.7Q-8.2,-22.7 -8.2,-22.7L-8.2,-22.7Q-8.3,-22.8 -8.3,-22.8L-8.3,-22.8Q-8.4,-22.9 -8.4,-22.9L-8.4,-22.9Q-8.4,-23 -8.5,-23L-8.5,-23Q-8.5,-23.1 -8.5,-23.2L-8.5,-23.2Q-8.5,-23.3 -8.6,-23.3L-8.6,-23.3Q-8.6,-23.4 -8.6,-23.5Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M26.1,-6.3L26.1,-6.4L26.1,-6.6L26.2,-6.8L26.2,-7L26.3,-7.2L26.4,-7.4L26.5,-7.5L26.6,-7.7L26.7,-7.8L26.8,-8L26.9,-8.1L27.1,-8.1L27.2,-8.2L27.3,-8.2L27.4,-8.2L27.5,-8.2L27.6,-8.1L27.7,-8.1L27.8,-8L27.9,-7.9L27.9,-7.7L28,-7.6L28,-7.4L28,-7.2L28,-7.1L28,-6.9L27.9,-6.7L27.9,-6.5L27.8,-6.3L27.7,-6.1L27.6,-6L27.5,-5.8L27.4,-5.7L27.3,-5.5L27.2,-5.5L27.1,-5.4L26.9,-5.3L26.8,-5.3L26.7,-5.3L26.6,-5.3L26.5,-5.4L26.4,-5.4L26.3,-5.5L26.2,-5.6L26.2,-5.8L26.1,-5.9L26.1,-6.1Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M1,-18Q1,-18.1 1,-18.3L1,-18.3Q1,-18.4 1,-18.6L1,-18.6Q1,-18.8 1.1,-18.9L1.1,-18.9Q1.1,-19.1 1.1,-19.2L1.2,-19.3Q1.2,-19.4 1.3,-19.6L1.3,-19.6Q1.3,-19.7 1.4,-19.9L1.4,-19.9Q1.5,-20 1.5,-20.2L1.6,-20.2Q1.6,-20.3 1.7,-20.4L1.7,-20.5Q1.8,-20.6 1.9,-20.7L1.9,-20.7Q2,-20.8 2.1,-20.9L2.1,-20.9Q2.2,-21 2.3,-21.1L2.3,-21.1Q2.4,-21.2 2.5,-21.3L2.6,-21.3Q2.7,-21.3 2.8,-21.4L2.8,-21.4Q2.9,-21.4 3,-21.4L3,-21.4Q3.1,-21.5 3.2,-21.5L3.2,-21.5Q3.3,-21.5 3.4,-21.4L3.4,-21.4Q3.5,-21.4 3.6,-21.4L3.6,-21.4Q3.7,-21.3 5.6,-20.4L15.9,-15.3Q17.8,-14.3 17.9,-14.2L17.9,-14.2Q18,-14.2 18,-14.1L18.1,-14.1Q18.1,-14 18.2,-13.9L18.2,-13.9Q18.3,-13.8 18.3,-13.7L18.3,-13.7Q18.3,-13.6 18.4,-13.4L18.4,-13.4Q18.4,-13.3 18.4,-13.2L18.4,-13.1Q18.5,-13 18.5,-12.9L18.5,-12.9Q18.5,-12.7 18.5,-12.6L18.5,-12.5Q18.5,-12.4 18.4,-12.3L18.4,-12.2Q18.4,-12.1 18.4,-11.9L18.4,-11.9Q18.3,-11.7 18.3,-11.6L18.3,-11.6Q18.3,-11.4 18.2,-11.3L18.2,-11.2Q18.1,-11.1 18.1,-11L18,-10.9Q18,-10.8 17.9,-10.7L17.9,-10.6Q17.8,-10.5 17.7,-10.4L17.7,-10.4Q17.6,-10.2 17.5,-10.1L17.5,-10.1Q17.4,-10 17.3,-9.9L17.3,-9.9Q17.2,-9.8 17.1,-9.7L17.1,-9.7Q17,-9.6 16.9,-9.6L16.9,-9.6Q16.8,-9.5 16.7,-9.5L16.7,-9.5Q16.6,-9.4 16.5,-9.4L16.5,-9.4Q16.4,-9.4 16.3,-9.4L16.2,-9.4Q16.2,-9.4 16.1,-9.4L16,-9.4Q16,-9.4 15.9,-9.4L15.9,-9.4Q15.8,-9.5 13.8,-10.5L3.6,-15.6Q1.6,-16.6 1.6,-16.6L1.5,-16.6Q1.5,-16.7 1.4,-16.8L1.4,-16.8Q1.3,-16.8 1.3,-16.9L1.3,-16.9Q1.2,-17 1.2,-17.1L1.1,-17.2Q1.1,-17.3 1.1,-17.4L1.1,-17.4Q1,-17.5 1,-17.7L1,-17.7Q1,-17.8 1,-17.9Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <path
        d="M15.1,-11L15.1,-11.4L15.2,-11.7L15.2,-12L15.3,-12.3L15.5,-12.7L15.6,-13L15.8,-13.3L16,-13.5L16.2,-13.8L16.4,-14L16.6,-14.1L16.8,-14.3L17,-14.3L17.2,-14.4L17.4,-14.4L17.6,-14.4L17.8,-14.3L18,-14.2L18.1,-14L18.3,-13.8L18.3,-13.6L18.4,-13.3L18.5,-13L18.5,-12.7L18.5,-12.4L18.4,-12.1L18.3,-11.7L18.3,-11.4L18.1,-11.1L18,-10.8L17.8,-10.5L17.6,-10.2L17.4,-10L17.2,-9.8L17,-9.6L16.8,-9.5L16.6,-9.4L16.4,-9.4L16.2,-9.4L16,-9.4L15.8,-9.5L15.6,-9.6L15.5,-9.8L15.3,-10L15.2,-10.2L15.2,-10.5L15.1,-10.7Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
      <g className="okonly">
        <g className="fx fx-tb-tool">
          <clipPath id={`${id}-tb-in2`}>
            <path d="M-15.9,-109L0,-117L35.4,-99.3L35.4,0.7L19.4,8.7L-15.9,-9Z" />
          </clipPath>
          <g clipPath={`url(#${id}-tb-in2)`}>
            <g className="acc">
              <path
                d="M-2.8,-12.6A1 0.5 0 0 1 -0.8,-12.6L-0.8,7.4A1 0.5 0 0 1 -2.8,7.4Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <ellipse
                cx="-1.8"
                cy="-12.6"
                rx="1"
                ry="0.5"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-3.7,-13.9A1.9 0.9 0 0 1 0.1,-13.9L-0.8,-12A1 0.5 0 0 1 -2.8,-12Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <ellipse
                cx="-1.8"
                cy="-13.9"
                rx="1.9"
                ry="0.9"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-4.8,-25.1A3 1.5 0 0 1 1.2,-25.1L1.2,-13.9A3 1.5 0 0 1 -4.8,-13.9Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-4.8,-16.4A3 1.5 0 0 0 1.2,-16.4"
                fill="none"
                stroke="var(--detail)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-4.8,-19.5A3 1.5 0 0 0 1.2,-19.5"
                fill="none"
                stroke="var(--detail)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-4.8,-22.6A3 1.5 0 0 0 1.2,-22.6"
                fill="none"
                stroke="var(--detail)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-4.8,-25.1C-3.4,-26.4 -2.9,-26.9 -1.8,-26.9C-0.6,-26.9 -0.1,-26.4 1.2,-25.1A3 1.5 0 0 1 -4.8,-25.1Z"
                fill="var(--face)"
                stroke="var(--line)"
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
        <g className="fx fx-tb-slip">
          <clipPath id={`${id}-tb-in3`}>
            <path d="M-15.9,-109L0,-117L35.4,-99.3L35.4,0.7L19.4,8.7L-15.9,-9Z" />
          </clipPath>
          <g clipPath={`url(#${id}-tb-in3)`}>
            <g className="acc">
              <path
                d="M-2.8,-12.6A1 0.5 0 0 1 -0.8,-12.6L-0.8,7.4A1 0.5 0 0 1 -2.8,7.4Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <ellipse
                cx="-1.8"
                cy="-12.6"
                rx="1"
                ry="0.5"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-3.7,-13.9A1.9 0.9 0 0 1 0.1,-13.9L-0.8,-12A1 0.5 0 0 1 -2.8,-12Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <ellipse
                cx="-1.8"
                cy="-13.9"
                rx="1.9"
                ry="0.9"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-4.8,-25.1A3 1.5 0 0 1 1.2,-25.1L1.2,-13.9A3 1.5 0 0 1 -4.8,-13.9Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-4.8,-16.4A3 1.5 0 0 0 1.2,-16.4"
                fill="none"
                stroke="var(--detail)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-4.8,-19.5A3 1.5 0 0 0 1.2,-19.5"
                fill="none"
                stroke="var(--detail)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-4.8,-22.6A3 1.5 0 0 0 1.2,-22.6"
                fill="none"
                stroke="var(--detail)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <path
                d="M-4.8,-25.1C-3.4,-26.4 -2.9,-26.9 -1.8,-26.9C-0.6,-26.9 -0.1,-26.4 1.2,-25.1A3 1.5 0 0 1 -4.8,-25.1Z"
                fill="var(--face)"
                stroke="var(--line)"
                strokeWidth="1"
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </g>
          </g>
        </g>
        <g className="fx fx-tb-hit">
          <g className="acc">
            <path
              d="M1.7,-44.5L5.1,-43.9M0.4,-42.8L4.2,-38.8M-1.9,-42.1L-1.9,-39.2M-4.1,-42.9L-8.1,-39.1M-5.2,-44.7L-8.7,-44.2M-4.8,-46.7L-9.9,-49.3M-2.9,-48L-4,-50.8M-0.5,-47.9L1.7,-52.6M1.3,-46.6L4.4,-48"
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
      <path
        d="M19.6,9Q18.9,8.6 19.6,6.5L23.6,-6.5Q24.2,-8.6 26.2,-9.6L27.6,-10.3Q29.5,-11.3 30.2,-11L30.3,-10.9Q30.9,-10.6 31.8,-8.6L35.4,-0.6Q36.2,1.4 34.3,2.4L22.3,8.4Q20.3,9.3 19.7,9Z"
        fill="var(--face)"
        stroke="var(--line)"
        strokeWidth="1"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </>
  );
}
