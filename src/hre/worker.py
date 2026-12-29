"""Fixed experiments only. JSON input on stdin, one JSON result on stdout."""
import sys
import json
import math
import os
from pathlib import Path
import platform
from importlib.metadata import version, PackageNotFoundError

packages = {}
for package in "numpy scipy sympy pint rdkit openmm pypdf matplotlib plotly nbformat".split():
    try:
        packages[package] = version(package)
    except PackageNotFoundError:
        packages[package] = None

NIST = "https://physics.nist.gov/PhysRefData/Handbook/Tables/hydrogentable"
H2 = "https://webbook.nist.gov/cgi/cbook.cgi?ID=C1333740&Mask=1000"


def compare(value, ref, unit, source):
    ppm = float(abs(value / ref - 1) * 1e6)
    return dict(value=value, reference=ref, unit=unit, source=source,
                error_ppm=ppm, tolerance_ppm=50, within_tolerance=ppm <= 50)


def atom(a):
    from scipy import constants as c
    n, m = a.get("upper", 2), a.get("lower", 1)
    if not 1 <= m < n <= 100:
        raise ValueError("1 <= lower < upper <= 100")
    ratio = 1 + c.m_e / c.m_p
    r = c.Rydberg / ratio
    energy = c.h * c.c * r / c.e
    wavelength = 1e9 / (r * (1/m**2 - 1/n**2))
    checks = {"ionization": compare(energy, 13.598433, "eV", NIST+"1.htm")}
    if (n, m) == (2, 1):
        checks["Lyman_alpha"] = compare(wavelength, 121.566824, "nm", NIST+"2.htm")
    return dict(model="Coulomb, reduced mass, no fine structure or QED",
                equation={"inverse_lambda_m": "R_H*(lower^-2-upper^-2)", "R_H_per_m": r},
                upper=n, lower=m, vacuum_nm=wavelength, ionization_eV=energy, checks=checks,
                plot=dict(x="n", y="E (eV)", points=[[i, -energy/i**2] for i in range(1, 13)]))


def radial(a):
    import numpy as np
    from scipy import constants as c
    from scipy.linalg import eigh_tridiagonal
    mu = c.m_e*c.m_p/(c.m_e+c.m_p)
    radius = c.hbar/(mu*c.c*c.alpha)
    scale = c.hbar**2/(mu*radius**2*c.e)
    grids = []
    for count in (1000, 2000, 4000):
        step = 40/count
        r = np.arange(1, count)*step
        energies, states = eigh_tridiagonal(1/step**2-1/r, np.full(count-2, -0.5/step**2),
                                           select="i", select_range=(0, 1))
        grids.append([count, *list(energies*scale)])
    p = states[:, 0]**2/step
    return dict(model="l=0 radial Schrodinger, Dirichlet at 0 and 40 reduced Bohr radii",
                equation={"diagonal": "1/dr^2-1/r", "off_diagonal": "-0.5/dr^2"},
                grids_N_E1s_E2s_eV=grids, radius_m=radius, integral=float(p.sum()*step),
                checks={"ionization": compare(-grids[-1][1], 13.598433, "eV", NIST+"1.htm")},
                plot=dict(x="r / aμ", y="P₁ₛ", points=np.column_stack((r, p))[:800:5].tolist()))


def symbolic(a):
    import sympy as s
    r, b = s.symbols("r b", positive=True)
    u = 2*r*s.exp(-r/b)/b**s.Rational(3, 2)
    norm = s.integrate(u**2, (r, 0, s.oo))
    residual = s.simplify(-s.diff(u, r, 2)/2-u/r+u/2).subs(b, 1)
    return dict(units="reduced atomic units", radial_u=str(u), norm=str(norm),
                residual_at_b1=str(residual), verified=bool(norm == 1 and residual == 0))


def convert(a):
    import pint
    units = pint.UnitRegistry()
    quantity = units.Quantity(a["value"], units.Unit(a["from"]))
    return dict(value=quantity.to(units.Unit(a["to"])).magnitude, unit=a["to"],
                dimensions=str(quantity.dimensionality))


def molecule(a):
    from rdkit import Chem
    from rdkit.Chem import rdMolDescriptors
    mol = Chem.MolFromSmiles("[H][H]")
    return dict(smiles=Chem.MolToSmiles(mol), formula=rdMolDescriptors.CalcMolFormula(mol),
                exact_mass_Da=rdMolDescriptors.CalcExactMolWt(mol), bonds=mol.GetNumBonds())


def vibration(a):
    import openmm as mm
    from openmm import unit
    from scipy import constants as c
    # Ground-state H2 constants are inputs to this harmonic test.
    omega = 2*math.pi*c.c*100*4401.213
    mass = 1.007825
    k = (mass*c.atomic_mass/2)*omega**2*c.N_A*1e-21
    system = mm.System()
    for _ in range(2):
        system.addParticle(mass)
    spring = mm.HarmonicBondForce()
    spring.addBond(0, 1, 0.074144, k)
    system.addForce(spring)
    dt = 0.02
    integrator = mm.VerletIntegrator(dt/1000)
    context = mm.Context(system, integrator, mm.Platform.getPlatformByName("Reference"))
    context.setPositions([[0, 0, 0], [0.074144+a.get("stretch_pm", 2)*0.001, 0, 0]])
    points = []
    for i in range(301):
        pos = context.getState(getPositions=True).getPositions().value_in_unit(unit.nanometer)
        points.append([i*dt*5, (pos[1][0]-pos[0][0])*1000])
        integrator.step(5)
    peaks = [x for i, (x, y) in enumerate(points[1:-1], 1)
             if points[i-1][1] < y >= points[i+1][1]]
    return dict(model="H2 classical harmonic Verlet, no dissociation", source=H2,
                inputs=dict(omega_e_cm_inverse=4401.213, re_pm=74.144, mass_Da=mass, dt_fs=dt),
                k_kJ_mol_nm2=k, theoretical_period_fs=2*math.pi*1e15/omega,
                measured_simulation_period_fs=(peaks[-1]-peaks[0])/(len(peaks)-1),
                plot=dict(x="t (fs)", y="H–H (pm)", points=points))


def document(a):
    from pypdf import PdfReader
    import io
    import base64
    reader = PdfReader(io.BytesIO(base64.b64decode(a["data"])))
    page = a["page"]
    if not 1 <= page <= len(reader.pages):
        raise ValueError("Page hors limites")
    text = reader.pages[page-1].extract_text()[:10000]
    return dict(page=page, pages=len(reader.pages), text=text,
                equation_candidates=[s[:300] for s in text.splitlines() if "=" in s][:20])


qe_dir = Path.home()/".zaalis"/"qe75"
os.environ.setdefault("ZAALIS_QE_PW", str(qe_dir/"bin"/"pw.exe"))
os.environ.setdefault("ZAALIS_QE_H_UPF", str(qe_dir/"H.UPF"))


def qe_configured():
    return all(Path(os.getenv(k, "")).is_absolute() and Path(os.getenv(k, "")).is_file()
               for k in ("ZAALIS_QE_PW", "ZAALIS_QE_H_UPF"))


def qe(a):
    import tempfile
    import hashlib
    import subprocess
    import re
    if not qe_configured():
        raise RuntimeError("Définir ZAALIS_QE_PW et ZAALIS_QE_H_UPF (chemins absolus)")
    d = a.get("distance_pm", 74)/200
    cutoff = a.get("cutoff_ry", 50)
    cell = a.get("cell_bohr", 20)
    deck = f"""&CONTROL
 calculation='scf', pseudo_dir='./', outdir='./'
/
&SYSTEM
 ibrav=1, celldm(1)={cell}, nat=2, ntyp=1, ecutwfc={cutoff}, ecutrho={cutoff*8}
/
&ELECTRONS
 conv_thr=1.0d-8
/
ATOMIC_SPECIES
H 1.007825 H.UPF
ATOMIC_POSITIONS angstrom
H {-d} 0 0
H {d} 0 0
K_POINTS gamma
"""
    with tempfile.TemporaryDirectory() as tmp:
        pseudo = Path(os.environ["ZAALIS_QE_H_UPF"]).read_bytes()
        if not re.search(rb"""element\s*=\s*['"]\s*H\s*['"]""", pseudo):
            raise ValueError("Le fichier UPF doit décrire H")
        (Path(tmp)/"H.UPF").write_bytes(pseudo)
        run = subprocess.run([os.environ["ZAALIS_QE_PW"]], cwd=tmp, input=deck,
                             text=True, errors="replace", capture_output=True, timeout=100,
                             creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if run.returncode:
            raise RuntimeError(f"pw.x ({run.returncode}) : " + (run.stderr or run.stdout)[-380:])
        output = run.stdout
    energy = re.findall(r"!\s+total energy\s+=\s+([-\d.]+)\s+Ry", output)
    if not energy or "JOB DONE." not in output or "convergence has been achieved" not in output or "convergence NOT achieved" in output:
        raise RuntimeError("SCF incomplet ou non convergé")
    iterations = re.findall(r"estimated scf accuracy\s+<\s*([0-9.Ee+-]+)\s+Ry", output)
    plot = dict(x="Itération SCF", y="log₁₀ erreur (Ry)", points=[
        [i, math.log10(float(v))] for i, v in enumerate(iterations, 1) if float(v) > 0])
    return dict(energy_Ry=float(energy[-1]), deck=deck, pseudo_sha256=hashlib.sha256(pseudo).hexdigest(),
                program=next((line.strip().split(" starts")[0] for line in output.splitlines() if "Program PWSCF" in line), ""),
                distance_pm=d*200, cutoff_ry=cutoff, cell_bohr=cell, plot=plot, stdout=output,
                status="À confirmer par convergence de la cellule et de la coupure")


def main(req):
    funcs = dict(atom=atom, radial=radial, symbolic=symbolic, convert=convert,
                 molecule=molecule, vibration=vibration, qe=qe, pdf=document,
                 status=lambda _: {"qe_configured": qe_configured()})
    return dict(python=platform.python_version(), versions=packages, **funcs[req["name"]](req["args"]))


if __name__ == "__main__":
    try:
        print(json.dumps(main(json.load(sys.stdin)), allow_nan=False))
    except Exception as exc:
        print(json.dumps({"error": type(exc).__name__+": "+str(exc)[:500]}))
        sys.exit(1)
